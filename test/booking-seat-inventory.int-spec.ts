/**
 * Integration and concurrency tests for trip-scoped seat inventory
 * (TRIP_SEAT_INVENTORY_REMEDIATION_PLAN.md §10). They need a real, disposable
 * PostgreSQL: row locks, SKIP LOCKED and conditional updates cannot be
 * reproduced with an in-memory database.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *   npm run test:db:down
 *
 * The schema is DROPPED and recreated at the start of the run. A guard refuses
 * any database that is not on this machine or that equals DB_URL.
 */
import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingService } from 'src/booking/booking.service';
import { HoldExpiryScheduler } from 'src/booking/hold-expiry.scheduler';
import { SavedPassengersService } from 'src/booking/saved-passengers.service';
import { StarPayClient } from 'src/booking/starpay.client';
import { ChapaClient } from 'src/booking/chapa.client';
import { SeatInventoryService, Tx } from 'src/booking/seat-inventory.service';
import { BookingLookupLimiter } from 'src/booking/lookup-limiter';
import Redis from 'ioredis';
import { FakeRedis } from './support/fake-redis';
import { CreateBookingDTO } from 'src/dto/create-booking.dto';
import { BookingStatus } from 'src/enums/booking-status.enum';
import { TripSeatStatus } from 'src/enums/trip-seat-status.enum';
import { PrismaService } from 'src/prisma/prisma.service';
import { Region } from 'src/generated/prisma/enums';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

const mockedPost = jest.fn();
// sendSMS never throws and resolves to whether the provider accepted it.
const mockedSendSMS = jest.fn((...args: unknown[]) => {
  void args;
  return Promise.resolve(true);
});

// Factories reference the mocks lazily (at call time), so hoisting is safe.
jest.mock('axios', () => ({
  __esModule: true,
  default: { post: (...args: unknown[]) => mockedPost(...args) as unknown },
}));
jest.mock('src/util/send-message', () => ({
  sendSMS: (...args: unknown[]) => mockedSendSMS(...args),
}));

process.env.STARPAY_REDIRECT_URL = 'https://web.test/booking/my-bookings';

// Ticket-number draws pass through to the real (crypto) source unless a test
// scripts them (C-7).
const realTicketNumbers = jest.requireActual<
  typeof import('src/booking/ticket-number')
>('src/booking/ticket-number');
const mockedDraw = jest.fn(realTicketNumbers.drawTicketNumber);
jest.mock('src/booking/ticket-number', () => ({
  ...jest.requireActual<typeof import('src/booking/ticket-number')>(
    'src/booking/ticket-number',
  ),
  drawTicketNumber: () => mockedDraw(),
}));

let prisma: PrismaService;
let seatInventory: SeatInventoryService;
let service: BookingService;
let orderCounter = 0;
let cityA: string;
let cityB: string;
let companyId: string;

function buildService(inventory: SeatInventoryService): BookingService {
  return new BookingService(
    prisma,
    inventory,
    new BookingLookupLimiter(new FakeRedis() as unknown as Redis),
    new SavedPassengersService(prisma),
    new StarPayClient(),
    new ChapaClient(),
  );
}

function inTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return prisma.$transaction(fn, { maxWait: 10_000, timeout: 30_000 });
}

beforeAll(async () => {
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  prisma = new PrismaService({
    get: () => withoutTls(url),
  } as unknown as ConfigService);
  await prisma.$connect();

  // Trips reference buses, routes, drivers, terminals and companies, which
  // these tests do not exercise. In this throwaway database only, drop those
  // foreign keys (cities stay). Every constraint on bookings, booking
  // passengers and trip seats is kept.
  await prisma.$executeRawUnsafe(`
    DO $$
    DECLARE r record;
    BEGIN
      FOR r IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_class f ON f.oid = c.confrelid
        WHERE c.contype = 'f' AND t.relname = 'trips' AND f.relname <> 'cities'
      LOOP
        EXECUTE format('ALTER TABLE trips DROP CONSTRAINT %I', r.conname);
      END LOOP;
    END $$;
  `);

  seatInventory = new SeatInventoryService();
  service = buildService(seatInventory);
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(', ')} RESTART IDENTITY CASCADE`,
  );

  const a = await prisma.city.create({
    data: { region: Region.Addis_Ababa, cityName: 'Origin' },
  });
  const b = await prisma.city.create({
    data: { region: Region.Oromia, cityName: 'Destination' },
  });
  cityA = a.id;
  cityB = b.id;
  // F34: only trips of an ACTIVE company can be booked
  companyId = randomUUID();
  await prisma.$executeRaw`
    INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                     status, "commissionValue", "createdAt", "updatedAt")
    VALUES (${companyId}::uuid, 'LIC-SEATS', 'Seat Bus', '0911111111', 'Addis Ababa',
            'Addis Ababa', 'ACTIVE', 7.5, NOW(), NOW())`;

  jest.clearAllMocks();
  mockedDraw.mockImplementation(realTicketNumbers.drawTicketNumber);
  mockedPost.mockImplementation(() =>
    Promise.resolve({
      data: { data: { order_id: `ORD-${++orderCounter}` } },
    }),
  );
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const SEATS = ['10', '11', '12', '13', '3', '4'];

/** A trip with its seats. Bus, route, driver and terminals are not seeded (see beforeAll); the company is (F34). */
async function createTrip(seatNumbers: string[] = SEATS): Promise<string> {
  const id = randomUUID();
  await prisma.$transaction([
    prisma.trip.create({
      data: {
        id,
        originCityId: cityA,
        destinationCityId: cityB,
        originTerminalId: randomUUID(),
        destinationTerminalId: randomUUID(),
        departureTime: new Date(Date.now() + 24 * 3600 * 1000),
        arrivalTime: new Date(Date.now() + 30 * 3600 * 1000),
        baseFare: 100,
        currentFare: 100,
        totalSeats: seatNumbers.length,
        availableSeats: seatNumbers.length,
        bookedSeats: 0,
        routeId: randomUUID(),
        driverId: randomUUID(),
        busId: randomUUID(),
        companyId,
      },
    }),
    prisma.tripSeat.createMany({
      data: seatNumbers.map((seatNumber) => ({ tripId: id, seatNumber })),
    }),
  ]);
  return id;
}

/** Books seats on a trip through the real service; returns the StarPay order id. */
async function book(tripId: string, seatNumbers: string[]): Promise<string> {
  const result = await service.createBooking({
    tripId,
    contactPersonName: 'Contact',
    contactPersonPhone: '0900000000',
    passengers: seatNumbers.map((seatNumber) => ({
      fullName: `Passenger ${seatNumber}`,
      // No own phone (the contact phone is used): these tests book the same
      // people on overlapping trips, which F41 refuses for an identified
      // passenger.
      seatNumber,
      idNumber: '',
    })),
  } as CreateBookingDTO);
  return String(result.data?.order_id);
}

function bookingByOrder(orderNumber: string) {
  return prisma.booking.findFirstOrThrow({ where: { orderNumber } });
}

function seatByNumber(tripId: string, seatNumber: string) {
  return prisma.tripSeat.findFirstOrThrow({ where: { tripId, seatNumber } });
}

async function seatsOf(tripId: string) {
  const seats = await prisma.tripSeat.findMany({ where: { tripId } });
  return Object.fromEntries(
    seats.map((s) => [
      s.seatNumber,
      { status: s.status as string, bookingId: s.bookingId },
    ]),
  );
}

function tripRow(tripId: string) {
  return prisma.trip.findUniqueOrThrow({ where: { id: tripId } });
}

async function expire(orderNumber: string) {
  await prisma.$executeRaw`
    UPDATE bookings SET "expiresAt" = NOW() - interval '1 minute' WHERE "orderNumber" = ${orderNumber}`;
}

/** Counters must equal the seat rows (plan I9). */
async function expectCountersMatchRows(tripId: string) {
  const trip = await tripRow(tripId);
  const seats = await prisma.tripSeat.findMany({ where: { tripId } });
  expect(trip.availableSeats).toBe(
    seats.filter(
      (s) => (s.status as string) === (TripSeatStatus.AVAILABLE as string),
    ).length,
  );
  expect(trip.bookedSeats).toBe(
    seats.filter(
      (s) => (s.status as string) === (TripSeatStatus.BOOKED as string),
    ).length,
  );
}

// ---------------------------------------------------------------------------
// integration
// ---------------------------------------------------------------------------

describe('trip-scoped seat inventory (integration)', () => {
  it('I1: paying for seat 12 on Trip A leaves seat 12 on Trip B untouched', async () => {
    const tripA = await createTrip();
    const tripB = await createTrip();
    const tripC = await createTrip();
    const orderA = await book(tripA, ['12']);
    const orderB = await book(tripB, ['12']);
    const bookingB = await bookingByOrder(orderB);

    const res = await service.starpayCallback({
      billRefNo: orderA,
      status: 'PAID',
    });

    expect(res.outcome).toBe('confirmed');
    expect((await seatsOf(tripA))['12'].status).toBe(TripSeatStatus.BOOKED);
    expect((await seatsOf(tripB))['12']).toEqual({
      status: TripSeatStatus.HELD,
      bookingId: bookingB.id,
    });
    expect((await seatsOf(tripC))['12'].status).toBe(TripSeatStatus.AVAILABLE);
    expect((await bookingByOrder(orderA)).status).toBe(BookingStatus.CONFIRMED);
    await expectCountersMatchRows(tripA);
    await expectCountersMatchRows(tripB);
    await expectCountersMatchRows(tripC);
  });

  it('I2: a multi-seat booking changes exactly its own seats on its own trip', async () => {
    const tripA = await createTrip();
    const tripB = await createTrip();
    const order = await book(tripA, ['10', '11', '12']);

    await service.starpayCallback({ billRefNo: order, status: 'PAID' });

    const a = await seatsOf(tripA);
    expect(['10', '11', '12'].map((n) => a[n].status)).toEqual([
      TripSeatStatus.BOOKED,
      TripSeatStatus.BOOKED,
      TripSeatStatus.BOOKED,
    ]);
    expect(a['13'].status).toBe(TripSeatStatus.AVAILABLE);
    expect(
      Object.values(await seatsOf(tripB)).every(
        (s) => s.status === (TripSeatStatus.AVAILABLE as string),
      ),
    ).toBe(true);
    await expectCountersMatchRows(tripA);
  });

  it("I3: a booking whose passenger points at another trip's seat is not confirmed", async () => {
    const tripA = await createTrip();
    const tripB = await createTrip();
    const order = await book(tripA, ['12']);
    const booking = await bookingByOrder(order);
    const seatB12 = await seatByNumber(tripB, '12');
    await prisma.bookingPassenger.updateMany({
      where: { bookingId: booking.id },
      data: { tripSeatId: seatB12.id },
    });

    const res = await service.starpayCallback({
      billRefNo: order,
      status: 'PAID',
    });

    expect(res.outcome).toBe('review_required');
    expect((await seatsOf(tripB))['12'].status).toBe(TripSeatStatus.AVAILABLE);
    expect((await seatsOf(tripA))['12'].status).toBe(TripSeatStatus.HELD);
    const after = await bookingByOrder(order);
    expect(after.status).toBe(BookingStatus.PENDING);
    expect(after.reviewRequired).toBe(true);
  });

  it('I4: a seat held by another booking cannot be allocated', async () => {
    const tripA = await createTrip();
    const orderX = await book(tripA, ['12']);
    const orderY = await book(tripA, ['13']);
    const bookingX = await bookingByOrder(orderX);
    const bookingY = await bookingByOrder(orderY);
    const seat12 = await seatByNumber(tripA, '12');
    await prisma.bookingPassenger.updateMany({
      where: { bookingId: bookingY.id },
      data: { tripSeatId: seat12.id, seatNumber: '12' },
    });

    const res = await service.starpayCallback({
      billRefNo: orderY,
      status: 'PAID',
    });

    expect(res.outcome).toBe('review_required');
    expect((await seatsOf(tripA))['12']).toEqual({
      status: TripSeatStatus.HELD,
      bookingId: bookingX.id,
    });
  });

  it('I5: a duplicate PAID callback changes nothing and sends nothing', async () => {
    const tripA = await createTrip();
    const order = await book(tripA, ['10', '11']);

    const first = await service.starpayCallback({
      billRefNo: order,
      status: 'PAID',
    });
    const smsAfterFirst = mockedSendSMS.mock.calls.length;
    const second = await service.starpayCallback({
      billRefNo: order,
      status: 'PAID',
    });

    expect(first.outcome).toBe('confirmed');
    expect(second.outcome).toBe('already_confirmed');
    expect(mockedSendSMS.mock.calls.length).toBe(smsAfterFirst);
    expect((await tripRow(tripA)).bookedSeats).toBe(2);
    await expectCountersMatchRows(tripA);
  });

  it("I6: releasing BOOKED seats frees only that booking's seats on its trip", async () => {
    const tripA = await createTrip();
    const tripB = await createTrip();
    const orderA = await book(tripA, ['12']);
    const orderB = await book(tripB, ['12']);
    await service.starpayCallback({ billRefNo: orderA, status: 'PAID' });
    await service.starpayCallback({ billRefNo: orderB, status: 'PAID' });
    const bookingA = await bookingByOrder(orderA);
    const bpA = await prisma.bookingPassenger.findMany({
      where: { bookingId: bookingA.id },
    });

    await inTransaction((tx) =>
      seatInventory.releaseSeats(
        tx,
        tripA,
        bpA.map((bp) => bp.tripSeatId),
        bookingA.id,
        TripSeatStatus.BOOKED,
        true,
      ),
    );

    expect((await seatsOf(tripA))['12'].status).toBe(TripSeatStatus.AVAILABLE);
    expect((await seatsOf(tripB))['12'].status).toBe(TripSeatStatus.BOOKED);
    await expectCountersMatchRows(tripA);
    await expectCountersMatchRows(tripB);
  });

  it("I7: expiry releases only the expired booking's seats and credits its own trip", async () => {
    const tripA = await createTrip();
    const tripB = await createTrip();
    const orderA = await book(tripA, ['12']);
    const orderB = await book(tripB, ['12']);
    await expire(orderA);

    // Viewing Trip B triggers expiry; the credit must go to Trip A.
    await service.getTripDetail(tripB);

    expect((await seatsOf(tripA))['12'].status).toBe(TripSeatStatus.AVAILABLE);
    expect((await seatsOf(tripB))['12'].status).toBe(TripSeatStatus.HELD);
    expect((await bookingByOrder(orderA)).status).toBe(BookingStatus.EXPIRED);
    expect((await bookingByOrder(orderB)).status).toBe(BookingStatus.PENDING);
    const bookingA = await bookingByOrder(orderA);
    expect(
      await prisma.bookingPassenger.count({
        where: { bookingId: bookingA.id },
      }),
    ).toBe(1);
    await expectCountersMatchRows(tripA);
    await expectCountersMatchRows(tripB);
  });

  it('I12: the scheduled job releases expired holds with nobody viewing the trip (F07)', async () => {
    const tripA = await createTrip();
    const tripB = await createTrip();
    const expired = await book(tripA, ['10', '11']);
    const live = await book(tripB, ['10']);
    await expire(expired);

    // No getTripDetail call: only the scheduler runs.
    const released = await new HoldExpiryScheduler(service).run();

    expect(released).toBeGreaterThanOrEqual(1);
    expect((await bookingByOrder(expired)).status).toBe(BookingStatus.EXPIRED);
    expect((await bookingByOrder(live)).status).toBe(BookingStatus.PENDING);
    const seatsA = await seatsOf(tripA);
    expect([seatsA['10'].status, seatsA['11'].status]).toEqual([
      TripSeatStatus.AVAILABLE,
      TripSeatStatus.AVAILABLE,
    ]);
    expect((await seatsOf(tripB))['10'].status).toBe(TripSeatStatus.HELD);
    await expectCountersMatchRows(tripA);
    await expectCountersMatchRows(tripB);

    // A second run finds nothing left to release.
    expect(await new HoldExpiryScheduler(service).run()).toBe(0);
  });

  it('I8: a failure after the seat update leaves no partial inventory', async () => {
    const tripA = await createTrip();
    const order = await book(tripA, ['10', '11']);
    const before = await tripRow(tripA);
    // SeatInventoryService is stateless, so a separate instance performs the
    // real update inside the same transaction (same transaction argument).
    const realInventory = new SeatInventoryService();
    const spy = jest
      .spyOn(seatInventory, 'confirmSeats')
      .mockImplementation(async (...args) => {
        await realInventory.confirmSeats(...args);
        throw new Error('simulated failure after seat update');
      });

    await expect(
      service.starpayCallback({ billRefNo: order, status: 'PAID' }),
    ).rejects.toThrow('simulated failure');
    spy.mockRestore();

    const seats = await seatsOf(tripA);
    expect(seats['10'].status).toBe(TripSeatStatus.HELD);
    expect(seats['11'].status).toBe(TripSeatStatus.HELD);
    expect((await bookingByOrder(order)).status).toBe(BookingStatus.PENDING);
    expect((await tripRow(tripA)).bookedSeats).toBe(before.bookedSeats);
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('I9: availability stays consistent through hold, confirm, fail and expire', async () => {
    const tripA = await createTrip();
    const o1 = await book(tripA, ['10']);
    const o2 = await book(tripA, ['11']);
    const o3 = await book(tripA, ['12', '13']);
    await expectCountersMatchRows(tripA);
    expect((await tripRow(tripA)).availableSeats).toBe(SEATS.length - 4);

    await service.starpayCallback({ billRefNo: o1, status: 'PAID' });
    await service.starpayCallback({ billRefNo: o2, status: 'FAILED' });
    await expire(o3);
    await service.releaseExpiredHolds();

    await expectCountersMatchRows(tripA);
    const detail = (await service.getTripDetail(tripA)) as {
      tripSeats: Record<string, unknown>[];
    };
    expect(detail.tripSeats).toHaveLength(SEATS.length);
    expect(Object.keys(detail.tripSeats[0]).sort()).toEqual([
      'id',
      'seatNumber',
      'status',
    ]);
  });

  it('I10: a FAILED callback releases the seats immediately and cancels the booking', async () => {
    const tripA = await createTrip();
    const order = await book(tripA, ['10']);

    const res = await service.starpayCallback({
      billRefNo: order,
      status: 'FAILED',
    });

    expect(res.outcome).toBe('payment_failed');
    expect((await seatsOf(tripA))['10']).toEqual({
      status: TripSeatStatus.AVAILABLE,
      bookingId: null,
    });
    const booking = await bookingByOrder(order);
    expect(booking.status).toBe(BookingStatus.CANCELLED);
    expect(booking.cancellationReason).toBe('Payment failed');
    await expectCountersMatchRows(tripA);
  });

  it('I11: late payment on an expired booking whose seat was resold is flagged, not confirmed', async () => {
    const tripA = await createTrip();
    const orderA = await book(tripA, ['12']);
    await expire(orderA);
    await service.releaseExpiredHolds();
    const orderB = await book(tripA, ['12']);
    const bookingB = await bookingByOrder(orderB);

    const res = await service.starpayCallback({
      billRefNo: orderA,
      status: 'PAID',
    });

    expect(res.outcome).toBe('review_required');
    const bookingA = await bookingByOrder(orderA);
    expect(bookingA.status).toBe(BookingStatus.EXPIRED);
    expect(bookingA.reviewRequired).toBe(true);
    expect((await seatsOf(tripA))['12']).toEqual({
      status: TripSeatStatus.HELD,
      bookingId: bookingB.id,
    });
  });

  it('unknown order and unknown status are acknowledged, not errors', async () => {
    const tripA = await createTrip();
    const order = await book(tripA, ['10']);

    await expect(
      service.starpayCallback({ billRefNo: 'ORD-unknown', status: 'PAID' }),
    ).resolves.toEqual({ received: true, outcome: 'unmatched' });
    await expect(
      service.starpayCallback({ billRefNo: order, status: 'REVERSED' }),
    ).resolves.toEqual({ received: true, outcome: 'review_required' });
    expect((await seatsOf(tripA))['10'].status).toBe(TripSeatStatus.HELD);
  });

  it('a StarPay failure releases the hold instead of leaving the seat blocked', async () => {
    const tripA = await createTrip();
    mockedPost.mockRejectedValueOnce(new Error('timeout'));

    await expect(book(tripA, ['10'])).rejects.toThrow(
      'Unable to initiate payment',
    );

    expect((await seatsOf(tripA))['10'].status).toBe(TripSeatStatus.AVAILABLE);
    const bookings = await prisma.booking.findMany();
    expect(bookings).toHaveLength(1);
    expect(bookings[0].status).toBe(BookingStatus.CANCELLED);
    await expectCountersMatchRows(tripA);
  });

  it('a seat number that is not on the trip is rejected with 400', async () => {
    const tripA = await createTrip(['1', '2']);
    await expect(book(tripA, ['99'])).rejects.toThrow(
      'does not exist on this trip',
    );
  });
});

// ---------------------------------------------------------------------------
// concurrency
// ---------------------------------------------------------------------------

describe('trip-scoped seat inventory (concurrency)', () => {
  it('C-1: 20 parallel holds of one seat → exactly one wins', async () => {
    const tripA = await createTrip();

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => book(tripA, ['12'])),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    expect(ok).toHaveLength(1);
    expect(failed.every((r) => r.reason instanceof ConflictException)).toBe(
      true,
    );
    expect((await seatsOf(tripA))['12'].status).toBe(TripSeatStatus.HELD);
    await expectCountersMatchRows(tripA);
  });

  it('C-2: overlapping seat sets in opposite order never deadlock', async () => {
    for (let round = 0; round < 10; round++) {
      const tripA = await createTrip();
      const results = await Promise.allSettled([
        book(tripA, ['3', '4']),
        book(tripA, ['4', '3']),
      ]);
      const failed = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(failed.every((r) => r.reason instanceof ConflictException)).toBe(
        true,
      );
    }
  });

  it('C-3: parallel duplicate PAID callbacks apply once', async () => {
    const tripA = await createTrip();
    const order = await book(tripA, ['10', '11']);

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        service.starpayCallback({ billRefNo: order, status: 'PAID' }),
      ),
    );

    const outcomes = results.map((r) => r.outcome).sort();
    expect(outcomes.filter((o) => o === 'confirmed')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'already_confirmed')).toHaveLength(4);
    expect(mockedSendSMS).toHaveBeenCalledTimes(2); // one per passenger
    expect((await tripRow(tripA)).bookedSeats).toBe(2);
    await expectCountersMatchRows(tripA);
  });

  it('C-4: PAID callback racing expiry ends in one consistent state', async () => {
    for (let round = 0; round < 10; round++) {
      const tripA = await createTrip();
      const order = await book(tripA, ['10']);
      await expire(order);

      await Promise.all([
        service.starpayCallback({ billRefNo: order, status: 'PAID' }),
        service.releaseExpiredHolds(),
      ]);

      const booking = await bookingByOrder(order);
      const seat = (await seatsOf(tripA))['10'];
      if ((booking.status as string) === (BookingStatus.CONFIRMED as string)) {
        expect(seat).toEqual({
          status: TripSeatStatus.BOOKED,
          bookingId: booking.id,
        });
      } else {
        expect(booking.status).toBe(BookingStatus.EXPIRED);
        expect(booking.reviewRequired).toBe(true);
        expect(seat).toEqual({
          status: TripSeatStatus.AVAILABLE,
          bookingId: null,
        });
      }
      await expectCountersMatchRows(tripA);
    }
  });

  it('C-5: parallel expiry runs release each booking once', async () => {
    const tripA = await createTrip();
    const orders = [await book(tripA, ['10']), await book(tripA, ['11'])];
    for (const order of orders) {
      await expire(order);
    }

    await Promise.all([
      service.releaseExpiredHolds(),
      service.releaseExpiredHolds(),
      service.getTripDetail(tripA),
    ]);

    expect((await tripRow(tripA)).availableSeats).toBe(SEATS.length);
    await expectCountersMatchRows(tripA);
  });

  it('C-6: hold on Trip A and payment on Trip B for the same seat number are independent', async () => {
    const tripA = await createTrip();
    const tripB = await createTrip();
    const orderB = await book(tripB, ['12']);

    const [orderA, callback] = await Promise.all([
      book(tripA, ['12']),
      service.starpayCallback({ billRefNo: orderB, status: 'PAID' }),
    ]);

    expect(callback.outcome).toBe('confirmed');
    const bookingA = await bookingByOrder(orderA);
    expect((await seatsOf(tripA))['12']).toEqual({
      status: TripSeatStatus.HELD,
      bookingId: bookingA.id,
    });
    expect((await seatsOf(tripB))['12'].status).toBe(TripSeatStatus.BOOKED);
  });

  it('C-7: parallel payments on one trip get different ticket numbers even when the random draws collide', async () => {
    const trip = await createTrip();
    const orderA = await book(trip, ['10']);
    const orderB = await book(trip, ['11']);

    // The first four draws are all 111111: without the per-trip lock both
    // payments would take it, and the unique index would fail one of them.
    let draws = 0;
    mockedDraw.mockImplementation(() =>
      ++draws <= 4 ? '111111' : String(draws).padStart(6, '0'),
    );

    const results = await Promise.all(
      [orderA, orderB].map((billRefNo) =>
        service.starpayCallback({ billRefNo, status: 'PAID' }),
      ),
    );

    expect(results.map((r) => r.outcome)).toEqual(['confirmed', 'confirmed']);
    const numbers = (
      await prisma.bookingPassenger.findMany({
        where: { tripId: trip },
        select: { ticketNumber: true },
      })
    ).map((row) => row.ticketNumber);
    expect(numbers).toHaveLength(2);
    expect(new Set(numbers).size).toBe(2);
    expect(numbers).toContain('111111');
    expect(mockedSendSMS).toHaveBeenCalledTimes(2);
  });

  it('C-8: the same ticket number may be issued on two different trips', async () => {
    const tripA = await createTrip();
    const tripB = await createTrip();
    const orderA = await book(tripA, ['10']);
    const orderB = await book(tripB, ['10']);
    mockedDraw.mockImplementation(() => '222222');

    for (const billRefNo of [orderA, orderB]) {
      expect(
        (await service.starpayCallback({ billRefNo, status: 'PAID' })).outcome,
      ).toBe('confirmed');
    }
    expect(
      await prisma.bookingPassenger.count({
        where: { ticketNumber: '222222' },
      }),
    ).toBe(2);
  });
});
