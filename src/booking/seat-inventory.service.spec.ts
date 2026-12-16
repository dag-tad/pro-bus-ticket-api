import { BadRequestException, ConflictException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { Trip } from 'src/entity/trip.entity';
import { TripSeat } from 'src/entity/trip-seat.entity';
import { TripSeatStatus } from 'src/enums/trip-seat-status.enum';
import { SeatInventoryService } from './seat-inventory.service';

/**
 * Unit tests with a recording fake query builder. They pin down the SQL
 * filters of every seat write; behaviour against real PostgreSQL (locks,
 * concurrency) is covered by test/booking-seat-inventory.int-spec.ts.
 */

type Recorded = {
  target?: unknown;
  set?: Record<string, unknown>;
  wheres: string[];
  params: Record<string, unknown>;
  lock?: string;
  orderBy?: string;
};

interface FakeQueryBuilder {
  update(target: unknown): FakeQueryBuilder;
  set(values: Record<string, unknown>): FakeQueryBuilder;
  where(sql: string, params?: Record<string, unknown>): FakeQueryBuilder;
  andWhere(sql: string, params?: Record<string, unknown>): FakeQueryBuilder;
  setParameters(params: Record<string, unknown>): FakeQueryBuilder;
  orderBy(column: string): FakeQueryBuilder;
  setLock(mode: string): FakeQueryBuilder;
  getMany(): Promise<Partial<TripSeat>[]>;
  execute(): Promise<{ affected: number }>;
}

function createFakeManager(options: {
  affected?: number[];
  selectRows?: Partial<TripSeat>[];
}) {
  const affected = [...(options.affected ?? [])];
  const queries: Recorded[] = [];

  const builder = (): FakeQueryBuilder => {
    const q: Recorded = { wheres: [], params: {} };
    queries.push(q);
    const qb: FakeQueryBuilder = {
      update(target: unknown) {
        q.target = target;
        return qb;
      },
      set(values: Record<string, unknown>) {
        q.set = values;
        return qb;
      },
      where(sql: string, params?: Record<string, unknown>) {
        q.wheres.push(sql);
        Object.assign(q.params, params);
        return qb;
      },
      andWhere(sql: string, params?: Record<string, unknown>) {
        return qb.where(sql, params);
      },
      setParameters(params: Record<string, unknown>) {
        Object.assign(q.params, params);
        return qb;
      },
      orderBy(column: string) {
        q.orderBy = column;
        return qb;
      },
      setLock(mode: string) {
        q.lock = mode;
        return qb;
      },
      getMany: () => Promise.resolve(options.selectRows ?? []),
      execute: () => Promise.resolve({ affected: affected.shift() ?? 0 }),
    };
    return qb;
  };

  const manager = {
    createQueryBuilder: () => builder(),
    getRepository: () => ({ createQueryBuilder: () => builder() }),
  } as unknown as EntityManager;

  return { manager, queries };
}

const TRIP_A = 'trip-a';
const BOOKING = 'booking-1';

describe('SeatInventoryService', () => {
  const service = new SeatInventoryService();

  describe('confirmSeats (HELD → BOOKED)', () => {
    it('filters by seat ids, trip, owning booking and HELD status — never by seat number alone', async () => {
      const { manager, queries } = createFakeManager({ affected: [2, 1] });

      await service.confirmSeats(manager, TRIP_A, ['s1', 's2'], BOOKING);

      const seatUpdate = queries[0];
      expect(seatUpdate.target).toBe(TripSeat);
      expect(seatUpdate.set).toMatchObject({
        status: TripSeatStatus.BOOKED,
        bookingId: BOOKING,
      });
      expect(seatUpdate.wheres).toEqual(
        expect.arrayContaining([
          'id IN (:...seatIds)',
          '"tripId" = :tripId',
          'status = :from',
          '("bookingId" = :bookingId OR "bookingId" IS NULL)',
        ]),
      );
      expect(seatUpdate.wheres.join(' ')).not.toMatch(/seatNumber/);
      expect(seatUpdate.params).toMatchObject({
        seatIds: ['s1', 's2'],
        tripId: TRIP_A,
        from: TripSeatStatus.HELD,
        bookingId: BOOKING,
      });
    });

    it('updates the counters of the same trip only', async () => {
      const { manager, queries } = createFakeManager({ affected: [2, 1] });

      await service.confirmSeats(manager, TRIP_A, ['s1', 's2'], BOOKING);

      const counterUpdate = queries[1];
      expect(counterUpdate.target).toBe(Trip);
      expect(counterUpdate.params).toMatchObject({
        tripId: TRIP_A,
        available: 0,
        booked: 2,
      });
    });

    it('throws (so the transaction rolls back) when fewer rows change than requested', async () => {
      const { manager, queries } = createFakeManager({ affected: [1] });

      await expect(
        service.confirmSeats(manager, TRIP_A, ['s1', 's2'], BOOKING),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(queries).toHaveLength(1); // counters not touched
    });

    it('throws when more rows change than requested', async () => {
      const { manager } = createFakeManager({ affected: [5] });

      await expect(
        service.confirmSeats(manager, TRIP_A, ['s1'], BOOKING),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses an empty seat list', async () => {
      const { manager } = createFakeManager({});

      await expect(
        service.confirmSeats(manager, TRIP_A, [], BOOKING),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('holdSeats (AVAILABLE → HELD)', () => {
    it('only takes AVAILABLE, unowned seats of the trip and records the owner', async () => {
      const { manager, queries } = createFakeManager({ affected: [1, 1] });
      const expiresAt = new Date();

      await service.holdSeats(manager, TRIP_A, ['s1'], BOOKING, expiresAt);

      expect(queries[0].set).toEqual({
        status: TripSeatStatus.HELD,
        bookingId: BOOKING,
        expiresAt,
      });
      expect(queries[0].wheres).toEqual(
        expect.arrayContaining([
          '"tripId" = :tripId',
          'status = :from',
          '"bookingId" IS NULL',
        ]),
      );
      expect(queries[0].params).toMatchObject({
        tripId: TRIP_A,
        from: TripSeatStatus.AVAILABLE,
      });
      expect(queries[1].params).toMatchObject({
        tripId: TRIP_A,
        available: -1,
        booked: 0,
      });
    });

    it('throws when a seat was taken in the meantime', async () => {
      const { manager } = createFakeManager({ affected: [0] });

      await expect(
        service.holdSeats(manager, TRIP_A, ['s1'], BOOKING, new Date()),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('releaseSeats', () => {
    it('HELD release never touches BOOKED seats and credits only the released count', async () => {
      const { manager, queries } = createFakeManager({ affected: [1, 1] });

      const released = await service.releaseSeats(
        manager,
        TRIP_A,
        ['s1', 's2'],
        BOOKING,
        TripSeatStatus.HELD,
        false,
      );

      expect(released).toBe(1);
      expect(queries[0].params).toMatchObject({
        tripId: TRIP_A,
        from: TripSeatStatus.HELD,
        bookingId: BOOKING,
      });
      expect(queries[0].set).toEqual({
        status: TripSeatStatus.AVAILABLE,
        bookingId: null,
        expiresAt: null,
      });
      expect(queries[1].params).toMatchObject({
        tripId: TRIP_A,
        available: 1,
        booked: 0,
      });
    });

    it('BOOKED release decrements bookedSeats on the same trip', async () => {
      const { manager, queries } = createFakeManager({ affected: [2, 1] });

      await service.releaseSeats(
        manager,
        TRIP_A,
        ['s1', 's2'],
        BOOKING,
        TripSeatStatus.BOOKED,
        true,
      );

      expect(queries[0].params).toMatchObject({ from: TripSeatStatus.BOOKED });
      expect(queries[1].params).toMatchObject({
        tripId: TRIP_A,
        available: 2,
        booked: -2,
      });
    });

    it('strict mode throws on a shortfall', async () => {
      const { manager } = createFakeManager({ affected: [1] });

      await expect(
        service.releaseSeats(
          manager,
          TRIP_A,
          ['s1', 's2'],
          BOOKING,
          TripSeatStatus.BOOKED,
          true,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('does nothing for an empty seat list', async () => {
      const { manager, queries } = createFakeManager({});

      await expect(
        service.releaseSeats(
          manager,
          TRIP_A,
          [],
          BOOKING,
          TripSeatStatus.HELD,
          false,
        ),
      ).resolves.toBe(0);
      expect(queries).toHaveLength(0);
    });
  });

  describe('lockAvailableSeats', () => {
    it('locks the trip-scoped seats in id order', async () => {
      const { manager, queries } = createFakeManager({
        selectRows: [
          { id: 's1', seatNumber: '12', status: TripSeatStatus.AVAILABLE },
        ],
      });

      await service.lockAvailableSeats(manager, TRIP_A, ['12']);

      expect(queries[0].wheres).toEqual([
        'seat.tripId = :tripId',
        'seat.seatNumber IN (:...seatNumbers)',
      ]);
      expect(queries[0].params).toMatchObject({ tripId: TRIP_A });
      expect(queries[0].lock).toBe('pessimistic_write');
      expect(queries[0].orderBy).toBe('seat.id');
    });

    it('returns 400 for a seat number that is not on the trip', async () => {
      const { manager } = createFakeManager({ selectRows: [] });

      await expect(
        service.lockAvailableSeats(manager, TRIP_A, ['99']),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('returns 409 for a seat that is not AVAILABLE', async () => {
      const { manager } = createFakeManager({
        selectRows: [
          { id: 's1', seatNumber: '12', status: TripSeatStatus.HELD },
        ],
      });

      await expect(
        service.lockAvailableSeats(manager, TRIP_A, ['12']),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });
});
