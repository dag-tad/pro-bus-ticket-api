import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { TripSeatStatus } from 'src/enums/trip-seat-status.enum';
import { LockedSeat, SeatInventoryService, Tx } from './seat-inventory.service';

/**
 * Unit tests with a recording fake transaction client. They pin down the
 * filters of every seat write and the row-lock queries; behaviour against real
 * PostgreSQL (locks, concurrency) is covered by
 * test/booking-seat-inventory.int-spec.ts.
 */

type SeatUpdate = {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
};

type RawQuery = { sql: string; values: unknown[] };

function createFakeTx(options: {
  /** Rows changed by each tripSeat.updateMany call, in order. */
  seatCounts?: number[];
  /** Rows changed by each counter update ($executeRaw), in order. */
  counterCounts?: number[];
  selectRows?: Partial<LockedSeat>[];
}) {
  const seatCounts = [...(options.seatCounts ?? [])];
  const counterCounts = [...(options.counterCounts ?? [])];
  const seatUpdates: SeatUpdate[] = [];
  const selects: RawQuery[] = [];
  const counterUpdates: RawQuery[] = [];

  const toRaw = (strings: TemplateStringsArray, values: unknown[]) => {
    const query = Prisma.sql(strings, ...values);
    return {
      sql: query.text.replace(/\s+/g, ' ').trim(),
      values: query.values,
    };
  };

  const tx = {
    tripSeat: {
      updateMany: (args: SeatUpdate) => {
        seatUpdates.push(args);
        return Promise.resolve({ count: seatCounts.shift() ?? 0 });
      },
    },
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      selects.push(toRaw(strings, values));
      return Promise.resolve(options.selectRows ?? []);
    },
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      counterUpdates.push(toRaw(strings, values));
      return Promise.resolve(counterCounts.shift() ?? 1);
    },
  } as unknown as Tx;

  return { tx, seatUpdates, selects, counterUpdates };
}

/** Parameters of a counter update, in SQL order: available, booked, tripId. */
const counterParams = (query: RawQuery) => ({
  available: query.values[0],
  booked: query.values[1],
  tripId: query.values[2],
});

const TRIP_A = 'trip-a';
const BOOKING = 'booking-1';

describe('SeatInventoryService', () => {
  const service = new SeatInventoryService();

  describe('confirmSeats (HELD → BOOKED)', () => {
    it('filters by seat ids, trip, owning booking and HELD status — never by seat number alone', async () => {
      const { tx, seatUpdates } = createFakeTx({ seatCounts: [2] });

      await service.confirmSeats(tx, TRIP_A, ['s1', 's2'], BOOKING);

      expect(seatUpdates[0]).toEqual({
        where: {
          id: { in: ['s1', 's2'] },
          tripId: TRIP_A,
          status: TripSeatStatus.HELD,
          OR: [{ bookingId: BOOKING }, { bookingId: null }],
        },
        data: {
          status: TripSeatStatus.BOOKED,
          bookingId: BOOKING,
          expiresAt: null,
        },
      });
      expect(JSON.stringify(seatUpdates[0].where)).not.toMatch(/seatNumber/);
    });

    it('updates the counters of the same trip only', async () => {
      const { tx, counterUpdates } = createFakeTx({ seatCounts: [2] });

      await service.confirmSeats(tx, TRIP_A, ['s1', 's2'], BOOKING);

      expect(counterUpdates).toHaveLength(1);
      expect(counterUpdates[0].sql).toMatch(
        /^UPDATE trips SET .* WHERE id = \$3::uuid$/,
      );
      expect(counterParams(counterUpdates[0])).toEqual({
        tripId: TRIP_A,
        available: 0,
        booked: 2,
      });
    });

    it('throws (so the transaction rolls back) when fewer rows change than requested', async () => {
      const { tx, counterUpdates } = createFakeTx({ seatCounts: [1] });

      await expect(
        service.confirmSeats(tx, TRIP_A, ['s1', 's2'], BOOKING),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(counterUpdates).toHaveLength(0); // counters not touched
    });

    it('throws when more rows change than requested', async () => {
      const { tx } = createFakeTx({ seatCounts: [5] });

      await expect(
        service.confirmSeats(tx, TRIP_A, ['s1'], BOOKING),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('throws when the trip row is missing (counter update changed nothing)', async () => {
      const { tx } = createFakeTx({ seatCounts: [1], counterCounts: [0] });

      await expect(
        service.confirmSeats(tx, TRIP_A, ['s1'], BOOKING),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses an empty seat list', async () => {
      const { tx, seatUpdates } = createFakeTx({});

      await expect(
        service.confirmSeats(tx, TRIP_A, [], BOOKING),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(seatUpdates).toHaveLength(0);
    });
  });

  describe('holdSeats (AVAILABLE → HELD)', () => {
    it('only takes AVAILABLE, unowned seats of the trip and records the owner', async () => {
      const { tx, seatUpdates, counterUpdates } = createFakeTx({
        seatCounts: [1],
      });
      const expiresAt = new Date();

      await service.holdSeats(tx, TRIP_A, ['s1'], BOOKING, expiresAt);

      expect(seatUpdates[0]).toEqual({
        where: {
          id: { in: ['s1'] },
          tripId: TRIP_A,
          status: TripSeatStatus.AVAILABLE,
          bookingId: null,
        },
        data: { status: TripSeatStatus.HELD, bookingId: BOOKING, expiresAt },
      });
      expect(counterParams(counterUpdates[0])).toEqual({
        tripId: TRIP_A,
        available: -1,
        booked: 0,
      });
    });

    it('throws when a seat was taken in the meantime', async () => {
      const { tx } = createFakeTx({ seatCounts: [0] });

      await expect(
        service.holdSeats(tx, TRIP_A, ['s1'], BOOKING, new Date()),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('releaseSeats', () => {
    it('HELD release never touches BOOKED seats and credits only the released count', async () => {
      const { tx, seatUpdates, counterUpdates } = createFakeTx({
        seatCounts: [1],
      });

      const released = await service.releaseSeats(
        tx,
        TRIP_A,
        ['s1', 's2'],
        BOOKING,
        TripSeatStatus.HELD,
        false,
      );

      expect(released).toBe(1);
      expect(seatUpdates[0]).toEqual({
        where: {
          id: { in: ['s1', 's2'] },
          tripId: TRIP_A,
          status: TripSeatStatus.HELD,
          OR: [{ bookingId: BOOKING }, { bookingId: null }],
        },
        data: {
          status: TripSeatStatus.AVAILABLE,
          bookingId: null,
          expiresAt: null,
        },
      });
      expect(counterParams(counterUpdates[0])).toEqual({
        tripId: TRIP_A,
        available: 1,
        booked: 0,
      });
    });

    it('BOOKED release decrements bookedSeats on the same trip', async () => {
      const { tx, seatUpdates, counterUpdates } = createFakeTx({
        seatCounts: [2],
      });

      await service.releaseSeats(
        tx,
        TRIP_A,
        ['s1', 's2'],
        BOOKING,
        TripSeatStatus.BOOKED,
        true,
      );

      expect(seatUpdates[0].where).toMatchObject({
        status: TripSeatStatus.BOOKED,
      });
      expect(counterParams(counterUpdates[0])).toEqual({
        tripId: TRIP_A,
        available: 2,
        booked: -2,
      });
    });

    it('strict mode throws on a shortfall', async () => {
      const { tx } = createFakeTx({ seatCounts: [1] });

      await expect(
        service.releaseSeats(
          tx,
          TRIP_A,
          ['s1', 's2'],
          BOOKING,
          TripSeatStatus.BOOKED,
          true,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('does nothing for an empty seat list', async () => {
      const { tx, seatUpdates, counterUpdates } = createFakeTx({});

      await expect(
        service.releaseSeats(
          tx,
          TRIP_A,
          [],
          BOOKING,
          TripSeatStatus.HELD,
          false,
        ),
      ).resolves.toBe(0);
      expect(seatUpdates).toHaveLength(0);
      expect(counterUpdates).toHaveLength(0);
    });

    it('does not touch the counters when nothing was released', async () => {
      const { tx, counterUpdates } = createFakeTx({ seatCounts: [0] });

      await expect(
        service.releaseSeats(
          tx,
          TRIP_A,
          ['s1'],
          BOOKING,
          TripSeatStatus.HELD,
          false,
        ),
      ).resolves.toBe(0);
      expect(counterUpdates).toHaveLength(0);
    });
  });

  describe('lockAvailableSeats', () => {
    it('locks the trip-scoped seats in id order', async () => {
      const { tx, selects } = createFakeTx({
        selectRows: [
          { id: 's1', seatNumber: '12', status: TripSeatStatus.AVAILABLE },
        ],
      });

      await service.lockAvailableSeats(tx, TRIP_A, ['12']);

      expect(selects[0].sql).toMatch(
        /FROM trip_seats WHERE "tripId" = \$1::uuid AND "seatNumber" IN \(\$2\) ORDER BY id ASC FOR UPDATE$/,
      );
      expect(selects[0].values).toEqual([TRIP_A, '12']);
    });

    it('returns 400 for a seat number that is not on the trip', async () => {
      const { tx } = createFakeTx({ selectRows: [] });

      await expect(
        service.lockAvailableSeats(tx, TRIP_A, ['99']),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('returns 409 for a seat that is not AVAILABLE', async () => {
      const { tx } = createFakeTx({
        selectRows: [
          { id: 's1', seatNumber: '12', status: TripSeatStatus.HELD },
        ],
      });

      await expect(
        service.lockAvailableSeats(tx, TRIP_A, ['12']),
      ).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('lockBookingSeats', () => {
    it('locks only seats of the booking trip, by id, in id order', async () => {
      const { tx, selects } = createFakeTx({ selectRows: [] });

      await service.lockBookingSeats(tx, TRIP_A, ['s1', 's2']);

      expect(selects[0].sql).toMatch(
        /FROM trip_seats WHERE "tripId" = \$1::uuid AND id IN \(\$2::uuid,\$3::uuid\) ORDER BY id ASC FOR UPDATE$/,
      );
      expect(selects[0].values).toEqual([TRIP_A, 's1', 's2']);
    });

    it('runs no query for an empty id list', async () => {
      const { tx, selects } = createFakeTx({});

      await expect(service.lockBookingSeats(tx, TRIP_A, [])).resolves.toEqual(
        [],
      );
      expect(selects).toHaveLength(0);
    });
  });
});
