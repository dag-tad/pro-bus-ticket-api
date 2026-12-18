/**
 * Characterization tests for the booking service's reads, amounts and outgoing
 * messages (PRISMA_MIGRATION_PLAN.md step 4f). Seat-inventory safety (locks,
 * holds, callbacks, expiry, concurrency) is covered by
 * booking-seat-inventory.int-spec.ts. The snapshots were recorded with the TypeORM
 * implementation; the Prisma implementation must produce the same output.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *   npm run test:db:down
 *
 * Normalization is the one used by catalog-modules.int-spec.ts: JSON round trip,
 * seeded ids become labels, other uuids `<uuid>`, dates not seeded here `<date>`,
 * keys with null values dropped, user secrets dropped. Booking references (F26)
 * are random and become `<booking ref>`.
 */
// Time zone: test/support/global-setup.ts sets TZ=UTC (production runs in UTC).
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BookingService, returnUrlFor } from 'src/booking/booking.service';
import { SeatInventoryService } from 'src/booking/seat-inventory.service';
import {
  BookingLookupLimiter,
  LOOKUP_LOCKED,
} from 'src/booking/lookup-limiter';
import Redis from 'ioredis';
import { FakeRedis } from './support/fake-redis';
import {
  BOOKING_REFERENCE_PATTERN,
  drawBookingReference,
} from 'src/booking/booking-reference';
import { CreateBookingDTO } from 'src/dto/create-booking.dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

const mockedPost = jest.fn((...args: unknown[]) => {
  void args;
  return Promise.resolve({ data: { data: { order_id: 'ORD-1' } } });
});
// sendSMS never throws and resolves to whether the provider accepted it.
const mockedSendSMS = jest.fn((...args: unknown[]) => {
  void args;
  return Promise.resolve(true);
});
jest.mock('axios', () => ({
  __esModule: true,
  default: { post: (...args: unknown[]) => mockedPost(...args) },
}));
jest.mock('src/util/send-message', () => ({
  sendSMS: (...args: unknown[]) => mockedSendSMS(...args),
}));

process.env.STARPAY_PAYMENT_URL = 'https://starpay.test/orders';
process.env.STARPAY_CALLBACK = 'https://api.test';
process.env.STARPAY_API_KEY = 'test-starpay-key';
process.env.STARPAY_REDIRECT_URL = 'https://web.test/booking/my-bookings';

// ---------------------------------------------------------------- service under test

const redis = new FakeRedis();

// The snapshots were recorded with the TypeORM service (same scenarios, same
// normalization); since step 4f the service runs on Prisma.
function buildService(client: PrismaService): BookingService {
  return new BookingService(
    client,
    new SeatInventoryService(),
    new BookingLookupLimiter(redis as unknown as Redis),
  );
}

// ---------------------------------------------------------------- seed + normalization

const ids = {
  admin: randomUUID(),
  userDriver: randomUUID(),
  contactUser: randomUUID(),
  company1: randomUUID(),
  company2: randomUUID(),
  policy1: randomUUID(),
  policyOff: randomUUID(),
  tier1: randomUUID(),
  tier2: randomUUID(),
  cityAddis: randomUUID(),
  cityAdama: randomUUID(),
  terminalAddis: randomUUID(),
  terminalAdama: randomUUID(),
  model1: randomUUID(),
  bus1: randomUUID(),
  driver1: randomUUID(),
  route1: randomUUID(),
  tripA: randomUUID(),
  tripB: randomUUID(),
  tripC: randomUUID(),
  tripD: randomUUID(),
};
const labelById = new Map<string, string>(
  Object.entries(ids).map(([k, v]) => [v, `<${k}>`]),
);

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 8, 30, 0));
const at = (iso: string) => new Date(`${iso}Z`);
const TRIP_TIMES = [
  '2026-03-10T08:00:00',
  '2026-03-10T14:00:00',
  '2026-03-11T08:00:00',
  '2026-03-11T14:00:00',
  '2026-03-10T23:00:00',
  '2026-03-11T05:00:00',
];
const seededDates = new Set([
  ...[1, 2, 3, 4, 5, 20, 21].map((n) => day(n).toISOString()),
  ...TRIP_TIMES.map((iso) => at(iso).toISOString()),
]);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const SECRET_KEYS = new Set(['password', 'passwordHistory', 'fanNumber']);

function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || SECRET_KEYS.has(k)) continue;
      out[k] = normalizeValue(v);
    }
    return out;
  }
  if (typeof value === 'string') {
    if (labelById.has(value)) return labelById.get(value);
    if (BOOKING_REFERENCE_PATTERN.test(value)) return '<booking ref>';
    if (UUID_RE.test(value)) return '<uuid>';
    if (ISO_RE.test(value)) return seededDates.has(value) ? value : '<date>';
  }
  return value;
}

/** JSON round trip (what the HTTP layer sends), then normalize. */
function norm(value: unknown): unknown {
  return normalizeValue(JSON.parse(JSON.stringify(value ?? null)));
}

type Row = { [key: string]: unknown };

async function errorOf(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return 'no error';
  } catch (e) {
    const err = e as {
      constructor: { name: string };
      message: string;
      getStatus?: () => number;
    };
    return {
      error: err.constructor.name,
      status: err.getStatus?.(),
      message: err.message,
    };
  }
}

const layout = [
  [
    { type: 'seat', seatNumber: '1' },
    { type: 'seat', seatNumber: '2' },
  ],
  [
    { type: 'seat', seatNumber: '3' },
    { type: 'seat', seatNumber: '4' },
  ],
];

async function seed(prisma: PrismaService): Promise<void> {
  for (const [id, name, lic, n] of [
    [ids.company1, 'Selam Bus', 'LIC-1', 1],
    [ids.company2, 'Sky Bus', 'LIC-2', 2],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                       status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${lic}, ${name}, '0911111111', 'Addis Ababa', 'Addis Ababa',
              'ACTIVE', 7.5, ${day(n)}, ${day(n)})`;
  }
  for (const [id, first, phone, companyId, role, realm] of [
    [ids.admin, 'Ada', '0911000000', null, 'SUPER_ADMIN', 'SYSTEM'],
    [
      ids.userDriver,
      'Dawit',
      '0911000002',
      ids.company1,
      'DRIVER',
      'TRANSPORT_COMPANY',
    ],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                         "fanNumber", realm, role, gender, "createdAt", "updatedAt", "companyId")
      VALUES (${id}::uuid, ${first}, 'Tester', ${`${first.toLowerCase()}@x.test`}, ${phone}, 'hash',
              ARRAY['old-hash'], 'FAN', ${realm}::users_realm_enum, ${role}::users_role_enum,
              'MALE', ${day(1)}, ${day(1)}, ${companyId}::uuid)`;
  }
  // The signed-in passenger who makes the bookings before F26 (F28: booking
  // for other people needs an account).
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", phone, realm, role, "createdAt", "updatedAt")
    VALUES (${ids.contactUser}::uuid, 'Contact', 'Person', '0900000000', 'PASSANGER'::users_realm_enum,
            'PASSANGER'::users_role_enum, ${day(1)}, ${day(1)})`;
  await prisma.$executeRaw`
    INSERT INTO cancellation_policies (id, "companyId", description, enabled, "createdAt", "updatedAt") VALUES
      (${ids.policyOff}::uuid, ${ids.company2}::uuid, 'Old policy', false, ${day(1)}, ${day(1)}),
      (${ids.policy1}::uuid, ${ids.company1}::uuid, 'Standard', true, ${day(2)}, ${day(2)})`;
  await prisma.$executeRaw`
    INSERT INTO cancellation_policy_tiers (id, policy_tier_id, "hoursBeforeDeparture",
                                           "refundPercentage", "timeWindowLabel") VALUES
      (${ids.tier1}::uuid, ${ids.policy1}::uuid, 24, 80, '>= 24h'),
      (${ids.tier2}::uuid, ${ids.policy1}::uuid, 2.5, 50, NULL)`;
  await prisma.$executeRaw`
    INSERT INTO cities (id, region, "cityName", "createdAt", "updatedAt") VALUES
      (${ids.cityAddis}::uuid, 'Addis Ababa', 'Addis Ababa', ${day(1)}, ${day(1)}),
      (${ids.cityAdama}::uuid, 'Oromia', 'Adama', ${day(2)}, ${day(2)})`;
  await prisma.$executeRaw`
    INSERT INTO terminals (id, name, coordinates, "isActive", "cityId", "createdAt", "updatedAt") VALUES
      (${ids.terminalAddis}::uuid, 'Lamberet', '{"lat":9.03,"lng":38.79}'::json, true,
       ${ids.cityAddis}::uuid, ${day(1)}, ${day(1)}),
      (${ids.terminalAdama}::uuid, 'Adama Main', NULL, true, ${ids.cityAdama}::uuid, ${day(2)}, ${day(2)})`;
  await prisma.$executeRaw`
    INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats", class,
                            "seatLayout", enabled, "createdById", "createdAt", "updatedAt") VALUES
      (${ids.model1}::uuid, 'Coaster', 'Toyota', 2019, 4, 'standard',
       ${JSON.stringify(layout)}::json, true, ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
  await prisma.$executeRaw`
    INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                       "seatLayout", "createdById", "createdAt", "updatedAt")
    VALUES (${ids.bus1}::uuid, ${ids.company1}::uuid, ${ids.model1}::uuid, 'AA-1', '101',
            'active', ${JSON.stringify(layout)}::json, ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
  await prisma.$executeRaw`
    INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass", status,
                         "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn",
                         "createdAt", "updatedAt") VALUES
      (${ids.driver1}::uuid, ${ids.company1}::uuid, ${ids.userDriver}::uuid, 'L-1', 'C', 'ACTIVE',
       ${ids.admin}::uuid, ${day(20)}, ${day(21)}, ${day(3)}, ${day(3)})`;
  await prisma.$executeRaw`
    INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                        "destinationTerminalId", description, distance, price, stops, "isActive",
                        "estimatedDurationMinutes", "createdById", "createdAt", "updatedAt") VALUES
      (${ids.route1}::uuid, ${ids.company1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
       ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 'Express', 100, 350.5, '[]'::json, true,
       360, ${ids.admin}::uuid, ${day(5)}, ${day(5)})`;
  for (const [id, dep, arr, base, current, status, n] of [
    [ids.tripA, TRIP_TIMES[0], TRIP_TIMES[1], 350.5, 333.33, 'scheduled', 1],
    [ids.tripB, TRIP_TIMES[2], TRIP_TIMES[3], 300, 300, 'scheduled', 2],
    [ids.tripC, TRIP_TIMES[0], TRIP_TIMES[1], 280, 280, 'cancelled', 3],
    [ids.tripD, TRIP_TIMES[4], TRIP_TIMES[5], 250, 250, 'scheduled', 4],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
              ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, ${base}, ${current}, 4, 4, 0,
              ${status}::trips_status_enum, ${at(dep)}::timestamp, ${at(arr)}::timestamp,
              ${day(n)}::timestamp, ${day(n)}::timestamp)`;
    for (const seatNumber of ['1', '2', '3', '4']) {
      await prisma.$executeRaw`
        INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${seatNumber}, ${day(n)}, ${day(n)})`;
    }
  }
}

let prisma: PrismaService;
let s: BookingService;

beforeAll(async () => {
  if (new Date(2026, 0, 1).getTimezoneOffset() !== 0) {
    throw new Error(
      'Tests must run with TZ=UTC (see test/support/global-setup.ts)',
    );
  }
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  prisma = new PrismaService({
    get: () => withoutTls(url),
  } as unknown as ConfigService);
  await prisma.$connect();
  await seed(prisma);
  s = buildService(prisma);
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(() => {
  mockedPost.mockClear();
  mockedSendSMS.mockClear();
  redis.store.clear();
});

const booking = (
  tripId: string,
  passengers: {
    fullName: string;
    phone: string;
    seatNumber: string;
    idNumber?: string;
  }[],
): CreateBookingDTO =>
  ({
    tripId,
    contactPersonName: 'Contact Person',
    contactPersonPhone: '0900000000',
    passengers,
  }) as CreateBookingDTO;

/** The seeded passenger account behind the bookings before F26 (F28). */
const contactActor = { userId: ids.contactUser, realm: 'PASSANGER' };
const bookAs = (dto: CreateBookingDTO) => s.createBooking(dto, contactActor);

const sortSeats = (trip: Row) => ({
  ...trip,
  tripSeats: [...(trip.tripSeats as Row[])].sort((a, b) =>
    String(a.seatNumber).localeCompare(String(b.seatNumber)),
  ),
});

// ---------------------------------------------------------------- reads

describe('Booking reads', () => {
  it('searchTrips: trips between two cities on a date, any status', async () => {
    const result = norm(
      await s.searchTrips({
        departureCityId: ids.cityAddis,
        arrivalCityId: ids.cityAdama,
        departureDate: '2026-03-10',
      } as never),
    ) as Row[];
    expect(result.map((t) => t.id)).toMatchSnapshot();
    expect(result[0]).toMatchSnapshot();
  });

  it('getTripDetail: trip with relations and seat states; not found', async () => {
    expect(
      sortSeats(norm(await s.getTripDetail(ids.tripB)) as Row),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.getTripDetail(randomUUID())),
    ).toMatchSnapshot();
  });

  it('getCancellationPolicyByCompanyId: a policy with tiers; none', async () => {
    const policy = norm(
      await s.getCancellationPolicyByCompanyId(ids.company1),
    ) as Row;
    expect({
      ...policy,
      tiers: [...(policy.tiers as Row[])].sort((a, b) =>
        String(a.id).localeCompare(String(b.id)),
      ),
    }).toMatchSnapshot();
    // No enabled filter: a disabled policy is returned too.
    expect(
      norm(await s.getCancellationPolicyByCompanyId(ids.company2)),
    ).toMatchSnapshot();
    expect(
      norm(await s.getCancellationPolicyByCompanyId(randomUUID())),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------- booking flow

describe('Booking flow', () => {
  it('createBooking: stored amounts, passengers, seats and the StarPay order', async () => {
    const result = await bookAs(
      booking(ids.tripA, [
        { fullName: 'Second Seat', phone: '0922000002', seatNumber: '2' },
        {
          fullName: 'First Seat',
          phone: '0922000001',
          seatNumber: '1',
          idNumber: 'ID-1',
        },
      ]),
    );
    expect(norm(result)).toMatchSnapshot();

    expect(mockedPost).toHaveBeenCalledTimes(1);
    // the return address carries this booking's id (F25)
    const bookingId = (result as { booking: { id: string } }).booking.id;
    expect(
      JSON.parse(
        JSON.stringify(norm(mockedPost.mock.calls[0])).replace(
          bookingId,
          '<this booking>',
        ),
      ),
    ).toMatchSnapshot();

    const bookingRow = await prisma.booking.findFirstOrThrow({
      where: { tripId: ids.tripA },
      include: {
        passengers: {
          include: { passenger: true },
          orderBy: { seatNumber: 'asc' },
        },
      },
    });
    expect(
      norm({
        ...bookingRow,
        fare: bookingRow.fare.toFixed(2),
        platformFee: bookingRow.platformFee.toFixed(2),
        totalAmount: bookingRow.totalAmount.toFixed(2),
        passengers: bookingRow.passengers.map((p) => ({
          ...p,
          platformFee: p.platformFee.toFixed(2),
          totalAmount: p.totalAmount.toFixed(2),
        })),
      }),
    ).toMatchSnapshot();
    expect(
      norm(
        await prisma.tripSeat.findMany({
          where: { tripId: ids.tripA },
          orderBy: { seatNumber: 'asc' },
          select: { seatNumber: true, status: true, bookingId: true },
        }),
      ),
    ).toMatchSnapshot();
    expect(
      await prisma.trip.findUniqueOrThrow({
        where: { id: ids.tripA },
        select: { availableSeats: true, bookedSeats: true },
      }),
    ).toMatchSnapshot();
  });

  it('PAID callback: confirmation SMS and the ticket lookup', async () => {
    const res = await s.starpayCallback({ billRefNo: 'ORD-1', status: 'paid' });
    expect(res).toMatchSnapshot();
    await new Promise((r) => setTimeout(r, 50));
    expect(
      mockedSendSMS.mock.calls
        .map(([to, message]) => ({
          to,
          message: String(message)
            .replace(/Ticket no\. = \d{6}/, 'Ticket no. = <ticket>')
            .replace(/BT-[A-Z0-9]{8}/, '<booking ref>'),
        }))
        .sort((a, b) => String(a.to).localeCompare(String(b.to))),
    ).toMatchSnapshot();

    // Since F04: every passenger has their own number, and the SMS carries it.
    const withTicket = await prisma.bookingPassenger.findMany({
      where: { ticketNumber: { not: null } },
      select: {
        seatNumber: true,
        ticketNumber: true,
        passenger: { select: { phoneNumber: true } },
      },
      orderBy: { seatNumber: 'asc' },
    });
    expect(withTicket).toHaveLength(2);
    expect(withTicket[0].ticketNumber).not.toBe(withTicket[1].ticketNumber);
    for (const row of withTicket) {
      expect(row.ticketNumber).toMatch(/^\d{6}$/);
      const sms = mockedSendSMS.mock.calls.find(
        ([to]) => to === row.passenger.phoneNumber,
      );
      expect(String(sms?.[1])).toContain(
        `Ticket no. = ${row.ticketNumber} and seat no. = ${row.seatNumber}`,
      );
    }
    const first = withTicket[0];
    expect(
      norm(
        await s.getBookingDetailByBookingNumber(
          first.ticketNumber!,
          first.passenger.phoneNumber!,
        ),
      ),
    ).toMatchSnapshot();
    expect(
      await errorOf(() =>
        s.getBookingDetailByBookingNumber('nope', first.passenger.phoneNumber!),
      ),
    ).toMatchSnapshot();
    expect(
      norm(
        await prisma.booking.findFirstOrThrow({
          where: { tripId: ids.tripA },
          select: {
            status: true,
            paymentTime: true,
            orderNumber: true,
            reviewRequired: true,
          },
        }),
      ),
    ).toMatchSnapshot();
    expect(
      sortSeats(norm(await s.getTripDetail(ids.tripA)) as Row).tripSeats,
    ).toMatchSnapshot();
  });

  it('createBooking: rejected requests change nothing', async () => {
    const before = await prisma.booking.count();
    expect({
      noPassengers: await errorOf(() => bookAs(booking(ids.tripB, []))),
      sameSeatTwice: await errorOf(() =>
        bookAs(
          booking(ids.tripB, [
            { fullName: 'A', phone: '1', seatNumber: '3' },
            { fullName: 'B', phone: '2', seatNumber: '3' },
          ]),
        ),
      ),
      unknownTrip: await errorOf(() =>
        bookAs(
          booking(randomUUID(), [
            { fullName: 'A', phone: '1', seatNumber: '1' },
          ]),
        ),
      ),
      cancelledTrip: await errorOf(() =>
        bookAs(
          booking(ids.tripC, [{ fullName: 'A', phone: '1', seatNumber: '1' }]),
        ),
      ),
      seatNotOnTrip: await errorOf(() =>
        bookAs(
          booking(ids.tripB, [{ fullName: 'A', phone: '1', seatNumber: '9' }]),
        ),
      ),
      seatTaken: await errorOf(() =>
        bookAs(
          booking(ids.tripA, [{ fullName: 'A', phone: '1', seatNumber: '1' }]),
        ),
      ),
    }).toMatchSnapshot();
    expect(await prisma.booking.count()).toBe(before);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('createBooking: at most 10 seats in one booking (BR01, F21)', async () => {
    const passengers = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        fullName: `P${i}`,
        phone: '0922100000',
        seatNumber: String(i + 1),
      }));
    const message = 'At most 10 seats can be booked at once.';

    // the service, before anything is looked up or held
    const before = await prisma.booking.count();
    expect(
      await errorOf(() => bookAs(booking(ids.tripB, passengers(11)))),
    ).toEqual({ error: 'BadRequestException', status: 400, message });
    expect(await prisma.booking.count()).toBe(before);
    expect(mockedPost).not.toHaveBeenCalled();

    // the request body
    const errorsFor = async (n: number) => {
      const dto = plainToInstance(CreateBookingDTO, {
        tripId: randomUUID(),
        contactPersonName: 'A',
        contactPersonPhone: '0900000000',
        passengers: passengers(n),
      });
      return (await validate(dto)).flatMap((e) =>
        Object.values(e.constraints ?? {}),
      );
    };
    expect(await errorsFor(10)).toEqual([]);
    expect(await errorsFor(11)).toEqual([message]);
  });

  it('StarPay without an order id: the hold is cancelled', async () => {
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: {} } as never),
    );
    expect(
      await errorOf(() =>
        bookAs(
          booking(ids.tripB, [{ fullName: 'A', phone: '1', seatNumber: '4' }]),
        ),
      ),
    ).toMatchSnapshot();
    expect(
      norm(
        await prisma.booking.findFirstOrThrow({
          where: { tripId: ids.tripB },
          select: { status: true, cancellationReason: true, orderNumber: true },
        }),
      ),
    ).toMatchSnapshot();
    expect(
      await prisma.tripSeat.findFirstOrThrow({
        where: { tripId: ids.tripB, seatNumber: '4' },
        select: { status: true, bookingId: true },
      }),
    ).toEqual({ status: 'AVAILABLE', bookingId: null });
  });
});

// ---------------------------------------------------------------- intended changes

describe('Changes made during the Prisma port (step 4f)', () => {
  it('getCancellationPolicyByCompanyId without a company id returns null (was any policy)', async () => {
    expect(
      await s.getCancellationPolicyByCompanyId(undefined as unknown as string),
    ).toBeNull();
    expect(await s.getCancellationPolicyByCompanyId('')).toBeNull();
  });

  it('getBookingDetailByBookingNumber without a number is still not found', async () => {
    // Prisma would ignore an undefined filter and return any ticket.
    await expect(
      s.getBookingDetailByBookingNumber(
        undefined as unknown as string,
        '0922000001',
      ),
    ).rejects.toThrow('not found');
  });
});

// ---------------------------------------------------------------- F13

describe('F13: public trip and policy reads show only public fields', () => {
  const COMPANY_PUBLIC_KEYS = [
    'alternativePhone',
    'city',
    'description',
    'email',
    'id',
    'logoUrl',
    'name',
    'phoneNumber',
    'region',
    'tradeName',
    'website',
  ];

  const expectPublicTrip = (trip: Row) => {
    expect(trip).not.toHaveProperty('driver');
    expect(trip).not.toHaveProperty('driverId');
    expect(Object.keys(trip.company as Row).sort()).toEqual(
      COMPANY_PUBLIC_KEYS,
    );
    const bus = trip.bus as Row;
    expect(Object.keys(bus).sort()).toEqual([
      'busNumber',
      'id',
      'model',
      'seatLayout',
      'status',
    ]);
    expect(bus.model).not.toHaveProperty('createdById');
    expect(JSON.stringify(trip)).not.toMatch(
      /password|licen[cs]e|commission|AA-1/i,
    );
  };

  it('searchTrips and getTripDetail: no driver, the company profile, the bus without its plate', async () => {
    const [found] = (await s.searchTrips({
      departureCityId: ids.cityAddis,
      arrivalCityId: ids.cityAdama,
      departureDate: '2026-03-10',
    } as never)) as Row[];
    expectPublicTrip(found);
    expectPublicTrip((await s.getTripDetail(ids.tripB)) as Row);
  });

  it('getCancellationPolicyByCompanyId: tiers and the company profile only', async () => {
    const policy = (await s.getCancellationPolicyByCompanyId(
      ids.company1,
    )) as Row;
    expect(Object.keys(policy.company as Row).sort()).toEqual(
      COMPANY_PUBLIC_KEYS,
    );
    expect(JSON.stringify(policy.company)).not.toMatch(
      /licen[cs]e|commission/i,
    );
    expect((policy.tiers as Row[]).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- F04

describe('F04: ticket numbers per passenger, unique per trip, lookup with phone', () => {
  const paidTicket = async () => {
    const row = await prisma.bookingPassenger.findFirstOrThrow({
      where: { ticketNumber: { not: null } },
      orderBy: { seatNumber: 'asc' },
      select: {
        id: true,
        tripId: true,
        seatNumber: true,
        ticketNumber: true,
        passenger: { select: { fullName: true, phoneNumber: true } },
      },
    });
    return {
      ...row,
      ticketNumber: row.ticketNumber!,
      phone: row.passenger.phoneNumber!,
    };
  };

  it('the lookup needs the passenger phone: missing is 400, wrong is the same 404 as a wrong number', async () => {
    const ticket = await paidTicket();
    expect(
      await errorOf(() =>
        s.getBookingDetailByBookingNumber(ticket.ticketNumber, ''),
      ),
    ).toEqual({
      error: 'BadRequestException',
      message: 'The passenger phone number is required.',
      status: 400,
    });
    expect(
      await errorOf(() =>
        s.getBookingDetailByBookingNumber(ticket.ticketNumber, '0999999999'),
      ),
    ).toEqual({
      error: 'NotFoundException',
      message: `Ticket number: ${ticket.ticketNumber} not found`,
      status: 404,
    });
    const found = (await s.getBookingDetailByBookingNumber(
      ticket.ticketNumber,
      ` ${ticket.phone} `,
    )) as Row;
    expect({ name: found.passengerName, seat: found.seat }).toEqual({
      name: ticket.passenger.fullName,
      seat: ticket.seatNumber,
    });
  });

  it('booking passengers record their trip', async () => {
    const ticket = await paidTicket();
    expect(ticket.tripId).toBe(ids.tripA);
  });

  it('the database rejects a ticket number used twice on one trip', async () => {
    const ticket = await paidTicket();
    const other = await prisma.bookingPassenger.findFirstOrThrow({
      where: { tripId: ticket.tripId, id: { not: ticket.id } },
      select: { id: true },
    });
    const code = await prisma.bookingPassenger
      .update({
        where: { id: other.id },
        data: { ticketNumber: ticket.ticketNumber },
      })
      .then(
        () => null,
        (error: { code?: string }) => error.code,
      );
    expect(code).toBe('P2002');
  });
});

// ---------------------------------------------------------------- F05

describe('F05: one booking amount, base fare per seat plus the configured service fee', () => {
  // Trip D: baseFare 250, company1, four free seats. Fees are added per test and
  // removed afterwards.
  afterEach(async () => {
    await prisma.platformFee.deleteMany();
  });

  const addFee = (
    data: Partial<{
      type: 'percentage' | 'fixed';
      value: string;
      companyId: string | null;
      enabled: boolean;
    }>,
  ) =>
    prisma.platformFee.create({
      data: {
        type: data.type ?? 'percentage',
        value: data.value ?? '7.5',
        companyId: data.companyId ?? null,
        enabled: data.enabled ?? true,
        createdById: ids.admin,
      },
    });

  let order = 0;
  beforeEach(() => {
    order += 1;
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: `ORD-F05-${order}` } } }),
    );
  });

  /** The booking holding a seat of trip D: its amounts, passenger rows and StarPay order. */
  const amountsOf = async (seatNumber: string) => {
    const seat = await prisma.tripSeat.findFirstOrThrow({
      where: { tripId: ids.tripD, seatNumber },
      select: { bookingId: true },
    });
    const row = await prisma.booking.findUniqueOrThrow({
      where: { id: seat.bookingId! },
      include: { passengers: { orderBy: { seatNumber: 'asc' } } },
    });
    const [, body] = mockedPost.mock.calls[0] as [
      string,
      { amount: number; items: { unit_price: number; quantity: number }[] },
    ];
    const cents = (n: number) => Math.round(n * 100);
    return {
      booking: [row.fare, row.platformFee, row.totalAmount].map((v) =>
        v.toFixed(2),
      ),
      passengers: row.passengers.map((p) => [
        p.platformFee.toFixed(2),
        p.totalAmount.toFixed(2),
      ]),
      starPayAmount: body.amount,
      starPayItemsSumCents: body.items.reduce(
        (sum, i) => sum + cents(i.unit_price) * i.quantity,
        0,
      ),
    };
  };

  it('global percentage fee; another company’s fee is ignored', async () => {
    await addFee({ type: 'percentage', value: '7.5' });
    await addFee({ type: 'fixed', value: '99', companyId: ids.company2 });

    await bookAs(
      booking(ids.tripD, [
        { fullName: 'Fee One', phone: '0933000001', seatNumber: '1' },
        { fullName: 'Fee Two', phone: '0933000002', seatNumber: '2' },
      ]),
    );

    // 250 × 7.5% = 18.75 per seat.
    expect(await amountsOf('1')).toEqual({
      booking: ['500.00', '37.50', '537.50'],
      passengers: [
        ['18.75', '268.75'],
        ['18.75', '268.75'],
      ],
      starPayAmount: 537.5,
      starPayItemsSumCents: 53750,
    });
  });

  it('the company’s own fee wins over the global one', async () => {
    await addFee({ type: 'percentage', value: '7.5' });
    await addFee({ type: 'fixed', value: '20', companyId: ids.company1 });

    await bookAs(
      booking(ids.tripD, [
        { fullName: 'Fee Three', phone: '0933000003', seatNumber: '3' },
      ]),
    );

    expect(await amountsOf('3')).toEqual({
      booking: ['250.00', '20.00', '270.00'],
      passengers: [['20.00', '270.00']],
      starPayAmount: 270,
      starPayItemsSumCents: 27000,
    });
  });

  it('a disabled company fee is ignored, so the global one applies', async () => {
    await addFee({ type: 'percentage', value: '10' });
    await addFee({
      type: 'fixed',
      value: '20',
      companyId: ids.company1,
      enabled: false,
    });

    await bookAs(
      booking(ids.tripD, [
        { fullName: 'Fee Four', phone: '0933000004', seatNumber: '4' },
      ]),
    );

    expect(await amountsOf('4')).toEqual({
      booking: ['250.00', '25.00', '275.00'],
      passengers: [['25.00', '275.00']],
      starPayAmount: 275,
      starPayItemsSumCents: 27500,
    });
  });

  it('the database allows one enabled fee per scope and only sensible values', async () => {
    await addFee({ companyId: null });
    await addFee({ companyId: ids.company1 });
    await addFee({ companyId: null, enabled: false });
    const codeOf = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: { code?: string; message?: string }) =>
          e.code ?? String(e.message).slice(0, 80),
      );

    expect(await codeOf(addFee({ companyId: null }))).toBe('P2002');
    expect(await codeOf(addFee({ companyId: ids.company1 }))).toBe('P2002');
    // A second company may have its own.
    expect(await codeOf(addFee({ companyId: ids.company2 }))).toBeNull();

    const checkFailures = await Promise.all([
      codeOf(addFee({ type: 'percentage', value: '100.01', enabled: false })),
      codeOf(addFee({ type: 'fixed', value: '-1', enabled: false })),
    ]);
    for (const failure of checkFailures) {
      expect(String(failure)).not.toBe('null');
    }
    expect(
      await prisma.platformFee.count({
        where: { OR: [{ value: { lt: 0 } }, { value: { gt: 100 } }] },
      }),
    ).toBe(0);
    // A fixed fee may be above 100.
    expect(
      await codeOf(addFee({ type: 'fixed', value: '150', enabled: false })),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------- F08

describe('F08: the StarPay order carries the configured return address and our booking id', () => {
  const REDIRECT = 'https://web.test/booking/my-bookings';
  afterEach(() => {
    process.env.STARPAY_REDIRECT_URL = REDIRECT;
  });

  // Trip B seat 3 is free (seat 4 was released when StarPay gave no order id).
  const bookSeat3 = () =>
    bookAs(
      booking(ids.tripB, [
        { fullName: 'Return Trip', phone: '0966000001', seatNumber: '3' },
      ]),
    );

  it('redirectUrl comes from STARPAY_REDIRECT_URL and order_reference is the booking id', async () => {
    await bookSeat3();

    const [, body] = mockedPost.mock.calls[0] as [
      string,
      { redirectUrl: string; metadata: Record<string, unknown> },
    ];
    // The booking that now holds seat 3 of trip B.
    const stored = await prisma.tripSeat.findFirstOrThrow({
      where: { tripId: ids.tripB, seatNumber: '3' },
      select: { bookingId: true },
    });
    expect(body.metadata).toEqual({ order_reference: stored.bookingId });
    // F25: the configured address with the booking id
    expect(body.redirectUrl).toBe(`${REDIRECT}?bookingId=${stored.bookingId}`);
  });

  it('returnUrlFor keeps the configured query and adds the booking id (F25)', () => {
    expect(returnUrlFor('https://web.test/pay/return?lang=am', 'b-1')).toBe(
      'https://web.test/pay/return?lang=am&bookingId=b-1',
    );
    expect(returnUrlFor('https://web.test/r?bookingId=old', 'b-2')).toBe(
      'https://web.test/r?bookingId=b-2',
    );
  });

  it('a missing or unusable STARPAY_REDIRECT_URL refuses the booking before anything is held', async () => {
    const bookingsBefore = await prisma.booking.count();
    const seatsBefore = await prisma.tripSeat.findMany({
      where: { tripId: ids.tripB },
      orderBy: { seatNumber: 'asc' },
      select: { seatNumber: true, status: true },
    });
    for (const value of [
      undefined,
      '',
      '   ',
      'not a url',
      'ftp://web.test/x',
    ]) {
      if (value === undefined) delete process.env.STARPAY_REDIRECT_URL;
      else process.env.STARPAY_REDIRECT_URL = value;
      expect(
        await errorOf(() =>
          bookAs(
            booking(ids.tripB, [
              { fullName: 'No Return', phone: '0966000002', seatNumber: '4' },
            ]),
          ),
        ),
      ).toEqual({
        error: 'ServiceUnavailableException',
        status: 503,
        message:
          'Online payment is not available right now. Please try again later.',
      });
    }
    expect(mockedPost).not.toHaveBeenCalled();
    expect(await prisma.booking.count()).toBe(bookingsBefore);
    expect(
      await prisma.tripSeat.findMany({
        where: { tripId: ids.tripB },
        orderBy: { seatNumber: 'asc' },
        select: { seatNumber: true, status: true },
      }),
    ).toEqual(seatsBefore);
  });
});

// ---------------------------------------------------------------- F09

describe('F09: a failed confirmation SMS does not affect the payment', () => {
  afterEach(() => jest.restoreAllMocks());

  it('the PAID callback still confirms; the failure is logged with the order', async () => {
    // The F08 booking holding seat 3 of trip B is still pending.
    const seat = await prisma.tripSeat.findFirstOrThrow({
      where: { tripId: ids.tripB, seatNumber: '3' },
      select: { bookingId: true },
    });
    const { orderNumber } = await prisma.booking.findUniqueOrThrow({
      where: { id: seat.bookingId! },
      select: { orderNumber: true },
    });
    const errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    mockedSendSMS.mockResolvedValueOnce(false);

    expect(
      await s.starpayCallback({ billRefNo: orderNumber!, status: 'paid' }),
    ).toEqual({ received: true, outcome: 'confirmed' });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // the passenger SMS (which fails) and, since F28, the proxy booker's
    expect(mockedSendSMS).toHaveBeenCalledTimes(2);
    expect(errorLog).toHaveBeenCalledWith(
      `Confirmation SMS failed for order ${orderNumber}`,
    );
    expect(
      await prisma.booking.findUniqueOrThrow({
        where: { id: seat.bookingId! },
        select: { status: true },
      }),
    ).toEqual({ status: 'confirmed' });
  });
});

describe('F25: booking status for the payment-return page', () => {
  it('status, expiry, amount, trip and seats; no personal data', async () => {
    // the trip A booking made at the start of the suite (seats 1 and 2)
    const row = await prisma.booking.findFirstOrThrow({
      where: { tripId: ids.tripA },
      orderBy: { createdAt: 'asc' },
      select: { id: true, status: true, expiresAt: true, totalAmount: true },
    });
    const created = {
      booking: { ...row, totalAmount: row.totalAmount.toFixed(2) },
    };

    const result = await s.getBookingStatus(created.booking.id);
    expect(result).toMatchObject({
      id: created.booking.id,
      status: row.status,
      expiresAt: row.expiresAt,
      totalAmount: created.booking.totalAmount,
      seats: ['1', '2'],
    });
    expect(Object.keys(result.trip).sort()).toEqual([
      'arrivalTime',
      'company',
      'departureTime',
      'destination',
      'origin',
    ]);
    const text = JSON.stringify(result);
    for (const secret of [
      'Status One',
      '0933000001',
      'ticketNumber',
      'phone',
    ]) {
      expect(text).not.toContain(secret);
    }

    // the state the callback or the expiry sets is what the page sees
    await prisma.booking.update({
      where: { id: created.booking.id },
      data: { status: 'cancelled' },
    });
    expect((await s.getBookingStatus(created.booking.id)).status).toBe(
      'cancelled',
    );
  });

  it('an unknown id is 404', async () => {
    expect(await errorOf(() => s.getBookingStatus(randomUUID()))).toMatchObject(
      { status: 404, message: 'Booking not found.' },
    );
  });
});

// ---------------------------------------------------------------- F26

describe('F26: booking reference, contact person as booker and payer, payment rows', () => {
  const tripE = randomUUID();
  labelById.set(tripE, '<tripE>');

  const contact = (
    name: string,
    phone: string,
    passengers: { fullName: string; phone?: string; seatNumber: string }[],
  ): CreateBookingDTO =>
    ({
      tripId: tripE,
      contactPersonName: name,
      contactPersonPhone: phone,
      passengers,
    }) as CreateBookingDTO;

  const order = (orderId: string) =>
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: orderId } } }),
    );

  const paymentOf = (bookingId: string) =>
    prisma.payment.findFirstOrThrow({ where: { bookingId } });

  const bookingByOrder = (orderNumber: string) =>
    prisma.booking.findFirstOrThrow({ where: { orderNumber } });

  beforeAll(async () => {
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${tripE}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
              ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 400, 400, 4, 4, 0,
              'scheduled'::trips_status_enum, ${at('2026-04-01T08:00:00')}::timestamp,
              ${at('2026-04-01T14:00:00')}::timestamp, ${day(5)}::timestamp, ${day(5)}::timestamp)`;
    for (const seatNumber of ['1', '2', '3', '4']) {
      await prisma.$executeRaw`
        INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
        VALUES (${tripE}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
    }
  });

  it('drawBookingReference: BT- and 8 characters without look-alikes', () => {
    for (let i = 0; i < 500; i++) {
      const reference = drawBookingReference();
      expect(reference).toMatch(BOOKING_REFERENCE_PATTERN);
      expect(reference.slice(3)).not.toMatch(/[01OIL]/);
    }
  });

  it('a booking records its reference, the contact person as booker and payer, and a pending payment', async () => {
    // Since F28 booking for someone else needs an account: Meron, a passenger
    // without a password yet (as F26 makes for a guest contact), is signed in.
    const meron = await prisma.user.create({
      data: {
        firstName: 'Meron',
        lastName: 'Tadesse Alemu',
        phone: '0944000001',
        role: 'PASSANGER',
        realm: 'PASSANGER',
      },
    });
    order('ORD-F26-1');
    const result = await s.createBooking(
      // the account's name and phone are used, not these
      contact('Ignored Name', '0955999999', [
        { fullName: 'Child Passenger', seatNumber: '1' },
        {
          fullName: 'Adult Passenger',
          phone: '+251944000002',
          seatNumber: '2',
        },
      ]),
      { userId: meron.id, realm: 'PASSANGER' },
    );
    const reference = result.booking.bookingReference;
    expect(reference).toMatch(BOOKING_REFERENCE_PATTERN);

    // StarPay gets the contact phone as stored
    expect(mockedPost.mock.calls[0][1]).toMatchObject({
      customerName: 'Meron Tadesse Alemu',
      customerPhoneNumber: '0944000001',
    });

    const row = await prisma.booking.findUniqueOrThrow({
      where: { id: result.booking.id },
      include: {
        booker: true,
        passengers: {
          include: { passenger: true },
          orderBy: { seatNumber: 'asc' },
        },
      },
    });
    expect(row).toMatchObject({
      bookingReference: reference,
      contactName: 'Meron Tadesse Alemu',
      contactPhone: '0944000001',
      bookingType: 'proxy',
      orderNumber: 'ORD-F26-1',
    });
    // a new passenger user without a password (user decision)
    expect(row.booker).toMatchObject({
      firstName: 'Meron',
      lastName: 'Tadesse Alemu',
      phone: '0944000001',
      password: null,
      passwordSet: false,
      enabled: true,
      role: 'PASSANGER',
      realm: 'PASSANGER',
      companyId: null,
    });
    // no phone of their own is stored as none; a +251 number as 09…
    expect(row.passengers.map((p) => p.passenger.phoneNumber)).toEqual([
      null,
      '0944000002',
    ]);

    const payment = await paymentOf(row.id);
    expect(payment).toMatchObject({
      transactionReference: reference,
      gatewayTransactionId: 'ORD-F26-1',
      payerId: row.bookerId,
      companyId: ids.company1,
      status: 'pending',
      paymentMethod: null,
      paymentChannel: null,
      currency: 'ETB',
      paymentMetadata: { gateway: 'starpay' },
      paymentCompletedAt: null,
      paymentFailedAt: null,
    });
    expect(payment.amount.toFixed(2)).toBe(row.totalAmount.toFixed(2));
    expect(payment.platformFee.toFixed(2)).toBe(row.platformFee.toFixed(2));
    expect(payment.netAmount.toFixed(2)).toBe(
      row.totalAmount.minus(row.platformFee).toFixed(2),
    );
    expect(payment.paymentInitiatedAt).toBeInstanceOf(Date);

    // the return page sees the reference
    expect((await s.getBookingStatus(row.id)).bookingReference).toBe(reference);
  });

  it('the same contact phone reuses its user; an existing user is not changed', async () => {
    const first = await prisma.user.findUniqueOrThrow({
      where: { phone: '0944000001' },
    });

    order('ORD-F26-2');
    const again = await s.createBooking(
      contact('Someone Else', '0944000001', [
        { fullName: 'Third', seatNumber: '3' },
      ]),
    );
    order('ORD-F26-3');
    const staff = await s.createBooking(
      contact('Dawit Driver', '0911000002', [
        { fullName: 'Fourth', phone: '0911000002', seatNumber: '4' },
      ]),
    );

    const bookerOf = async (id: string) =>
      (await prisma.booking.findUniqueOrThrow({ where: { id } })).bookerId;
    expect(await bookerOf(again.booking.id)).toBe(first.id);
    expect(await bookerOf(staff.booking.id)).toBe(ids.userDriver);
    expect(again.booking.bookingReference).not.toBe(
      staff.booking.bookingReference,
    );

    expect(
      await prisma.user.findUniqueOrThrow({ where: { phone: '0944000001' } }),
    ).toEqual(first);
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: ids.userDriver },
        select: { firstName: true, role: true, realm: true, companyId: true },
      }),
    ).toEqual({
      firstName: 'Dawit',
      role: 'DRIVER',
      realm: 'TRANSPORT_COMPANY',
      companyId: ids.company1,
    });
    // each booking is paid by its contact person
    expect((await paymentOf(staff.booking.id)).payerId).toBe(ids.userDriver);
  });

  it('PAID: the payment completes; the SMS has the reference and reaches a passenger without a phone through the contact phone', async () => {
    const booking = await bookingByOrder('ORD-F26-1');

    expect(
      await s.starpayCallback({ billRefNo: 'ORD-F26-1', status: 'PAID' }),
    ).toEqual({ received: true, outcome: 'confirmed' });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const payment = await paymentOf(booking.id);
    expect(payment.status).toBe('completed');
    expect(payment.paymentCompletedAt).toBeInstanceOf(Date);

    const tickets = await prisma.bookingPassenger.findMany({
      where: { bookingId: booking.id },
      select: { seatNumber: true, ticketNumber: true },
      orderBy: { seatNumber: 'asc' },
    });
    // a proxy booking (F28): passengers are told who booked, and the booker
    // gets one confirmation
    expect(
      mockedSendSMS.mock.calls
        .map(([to, message]) => [to, message])
        .sort((a, b) =>
          `${String(a[0])}${String(a[1])}`.localeCompare(
            `${String(b[0])}${String(b[1])}`,
          ),
        ),
    ).toEqual([
      [
        '0944000001',
        `Dear Child Passenger. Booking ref. = ${booking.bookingReference}. Ticket no. = ${tickets[0].ticketNumber} and seat no. = 1. Booked by Meron Tadesse Alemu.`,
      ],
      [
        '0944000001',
        `Your booking ${booking.bookingReference} is confirmed: 2 seat(s) (1, 2) with Selam Bus, Addis Ababa -> Adama. Each passenger gets their ticket by SMS.`,
      ],
      [
        '0944000002',
        `Dear Adult Passenger. Booking ref. = ${booking.bookingReference}. Ticket no. = ${tickets[1].ticketNumber} and seat no. = 2. Booked by Meron Tadesse Alemu.`,
      ],
    ]);

    // a repeated callback changes nothing
    mockedSendSMS.mockClear();
    expect(
      await s.starpayCallback({ billRefNo: 'ORD-F26-1', status: 'PAID' }),
    ).toEqual({ received: true, outcome: 'already_confirmed' });
    expect(await paymentOf(booking.id)).toEqual(payment);
    expect(mockedSendSMS).not.toHaveBeenCalled();

    // the ticket lookup: the child by the contact phone (either spelling), the
    // adult only by their own phone
    const lookup = (ticket: string, phone: string) =>
      errorOf(() => s.getBookingDetailByBookingNumber(ticket, phone));
    const child = tickets[0].ticketNumber!;
    const adult = tickets[1].ticketNumber!;
    expect(
      (await s.getBookingDetailByBookingNumber(child, '0944000001'))
        .passengerName,
    ).toBe('Child Passenger');
    expect(
      (await s.getBookingDetailByBookingNumber(child, '+251944000001'))
        .passengerName,
    ).toBe('Child Passenger');
    expect(
      (await s.getBookingDetailByBookingNumber(adult, '+251944000002'))
        .passengerName,
    ).toBe('Adult Passenger');
    expect(await lookup(child, '0944000002')).toMatchObject({ status: 404 });
    expect(await lookup(adult, '0944000001')).toMatchObject({ status: 404 });
  });

  it('a failed payment, an expired hold and a failed StarPay order close the payment as failed, expired and cancelled', async () => {
    const failed = await bookingByOrder('ORD-F26-2');
    expect(
      await s.starpayCallback({ billRefNo: 'ORD-F26-2', status: 'FAILED' }),
    ).toEqual({ received: true, outcome: 'payment_failed' });
    expect(await paymentOf(failed.id)).toMatchObject({
      status: 'failed',
      failureDetails: { reason: 'Payment failed' },
    });
    expect((await paymentOf(failed.id)).paymentFailedAt).toBeInstanceOf(Date);

    const expired = await bookingByOrder('ORD-F26-3');
    await prisma.booking.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    await s.releaseExpiredHolds();
    expect(await paymentOf(expired.id)).toMatchObject({
      status: 'expired',
      failureDetails: { reason: 'Payment timeout' },
      paymentFailedAt: null,
    });

    mockedPost.mockImplementationOnce(() =>
      Promise.reject(new Error('StarPay is down')),
    );
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    expect(
      await errorOf(() =>
        s.createBooking(
          contact('Meron Tadesse', '0944000001', [
            { fullName: 'Retry', seatNumber: '3' },
          ]),
        ),
      ),
    ).toMatchObject({ status: 502 });
    jest.restoreAllMocks();
    const cancelled = await prisma.booking.findFirstOrThrow({
      where: { tripId: tripE, cancellationReason: 'Payment initiation failed' },
    });
    expect(await paymentOf(cancelled.id)).toMatchObject({
      status: 'cancelled',
      gatewayTransactionId: null,
      failureDetails: { reason: 'Payment initiation failed' },
    });

    // a late PAID for the expired booking leaves its payment as it is
    expect(
      await s.starpayCallback({ billRefNo: 'ORD-F26-3', status: 'PAID' }),
    ).toEqual({ received: true, outcome: 'review_required' });
    expect((await paymentOf(expired.id)).status).toBe('expired');
  });

  it("a guest's contact person becomes a new passenger user without a password", async () => {
    order('ORD-F26-4');
    const result = await s.createBooking(
      contact('  Selam  Guest Person ', '+251944000009', [
        {
          fullName: 'Selam Guest Person',
          phone: '0944000009',
          seatNumber: '3',
        },
        { fullName: 'Her Child', seatNumber: '4' },
      ]),
    );
    expect(mockedPost.mock.calls[0][1]).toMatchObject({
      customerName: 'Selam  Guest Person',
      customerPhoneNumber: '0944000009',
    });
    const row = await prisma.booking.findUniqueOrThrow({
      where: { id: result.booking.id },
      include: { booker: true },
    });
    expect(row).toMatchObject({
      bookingType: 'self',
      contactName: 'Selam  Guest Person',
      contactPhone: '0944000009',
    });
    expect(row.booker).toMatchObject({
      firstName: 'Selam',
      lastName: 'Guest Person',
      phone: '0944000009',
      password: null,
      passwordSet: false,
      enabled: true,
      role: 'PASSANGER',
      realm: 'PASSANGER',
      companyId: null,
    });
    expect((await paymentOf(row.id)).payerId).toBe(row.bookerId);
  });

  it('without a contact name or phone nothing is created', async () => {
    const before = await Promise.all([
      prisma.booking.count(),
      prisma.user.count(),
      prisma.payment.count(),
    ]);
    for (const [name, phone] of [
      ['  ', '0944000009'],
      ['Name', ''],
      ['Name', undefined],
    ]) {
      expect(
        await errorOf(() =>
          s.createBooking(
            contact(name as string, phone as string, [
              { fullName: 'X', seatNumber: '3' },
            ]),
          ),
        ),
      ).toEqual({
        error: 'BadRequestException',
        status: 400,
        message: 'The contact name and phone number are required.',
      });
    }
    expect(
      await Promise.all([
        prisma.booking.count(),
        prisma.user.count(),
        prisma.payment.count(),
      ]),
    ).toEqual(before);
    expect(mockedPost).not.toHaveBeenCalled();
  });

  it('the request body: contact phone required, passenger phone optional; both Ethiopian mobile numbers', async () => {
    const errorsFor = async (body: Record<string, unknown>) => {
      const dto = plainToInstance(CreateBookingDTO, {
        tripId: randomUUID(),
        contactPersonName: 'A',
        contactPersonPhone: '0911223344',
        passengers: [{ fullName: 'P', seatNumber: '1' }],
        ...body,
      });
      const errors = await validate(dto);
      const flat = (list: typeof errors): string[] =>
        list.flatMap((e) => [
          ...Object.values(e.constraints ?? {}),
          ...flat(e.children ?? []),
        ]);
      return { dto, messages: flat(errors) };
    };
    const passengerPhone = (phone: unknown) =>
      errorsFor({ passengers: [{ fullName: 'P', seatNumber: '1', phone }] });

    for (const phone of [
      '0911223344',
      '0711223344',
      '+251911223344',
      '+251711223344',
    ]) {
      expect((await errorsFor({ contactPersonPhone: phone })).messages).toEqual(
        [],
      );
      expect((await passengerPhone(phone)).messages).toEqual([]);
    }
    const contactMessage =
      'contactPersonPhone must be an Ethiopian mobile number such as 0911223344 or +251911223344';
    for (const phone of [
      '0811223344',
      '091122334',
      '251911223344',
      '+251811223344',
      '09112233445',
      ' 0911223344',
    ]) {
      expect(
        (await errorsFor({ contactPersonPhone: phone })).messages,
      ).toContain(contactMessage);
      expect((await passengerPhone(phone)).messages).toEqual([
        'phone must be an Ethiopian mobile number such as 0911223344 or +251911223344',
      ]);
    }
    // optional in the body since F28 (a signed-in passenger's account is
    // used); the service still requires it from guests
    expect(
      (await errorsFor({ contactPersonPhone: undefined })).messages,
    ).toEqual([]);

    // a blank passenger phone is no phone
    for (const phone of [undefined, '', '   ']) {
      const { dto, messages } = await passengerPhone(phone);
      expect(messages).toEqual([]);
      expect(dto.passengers[0].phone).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------- F27

describe('F27: lookup by booking reference and phone; failed lookups are limited', () => {
  // The F26 booking ORD-F26-1 (confirmed): contact 0944000001; seat 1 "Child
  // Passenger" without a phone, seat 2 "Adult Passenger" 0944000002.
  let reference: string;
  let childTicket: string;
  let adultTicket: string;

  beforeAll(async () => {
    const booking = await prisma.booking.findFirstOrThrow({
      where: { orderNumber: 'ORD-F26-1' },
      include: { passengers: { orderBy: { seatNumber: 'asc' } } },
    });
    reference = booking.bookingReference;
    [childTicket, adultTicket] = booking.passengers.map((p) => p.ticketNumber!);
  });

  const locked = {
    error: 'HttpException',
    status: 429,
    message: LOOKUP_LOCKED,
  };

  it('the contact phone sees every passenger with their tickets; a passenger phone only that passenger', async () => {
    const byContact = await s.lookupBookingByReference(reference, '0944000001');
    // ticket numbers are random; their values are checked below
    expect(
      norm({
        ...byContact,
        passengers: byContact.passengers.map((p) => ({
          ...p,
          ticketNumber: '<ticket>',
        })),
      }),
    ).toMatchSnapshot();
    expect(byContact.passengers).toEqual([
      {
        passengerName: 'Child Passenger',
        seat: '1',
        ticketNumber: childTicket,
      },
      {
        passengerName: 'Adult Passenger',
        seat: '2',
        ticketNumber: adultTicket,
      },
    ]);
    expect(byContact).toMatchObject({
      bookingReference: reference,
      bookingStatus: 'confirmed',
      bookedBy: 'Meron Tadesse Alemu',
    });

    // either spelling of the phone; the reference in any case, with spaces
    expect(
      await s.lookupBookingByReference(
        ` ${reference.toLowerCase()} `,
        '+251944000001',
      ),
    ).toEqual(byContact);

    const byAdult = await s.lookupBookingByReference(
      reference,
      '+251944000002',
    );
    expect(byAdult.passengers).toEqual([
      {
        passengerName: 'Adult Passenger',
        seat: '2',
        ticketNumber: adultTicket,
      },
    ]);
  });

  it('a wrong phone, an unknown or malformed reference are the same 404; missing values are 400', async () => {
    const notFound = {
      error: 'NotFoundException',
      status: 404,
      message: 'Booking not found.',
    };
    for (const [ref, phone] of [
      [reference, '0944000003'],
      ['BT-AAAAAAAA', '0944000001'],
      ['BT-0000', '0944000001'],
      ['ORD-F26-1', '0944000001'],
    ]) {
      expect(
        await errorOf(() => s.lookupBookingByReference(ref, phone)),
      ).toEqual(notFound);
    }
    expect(
      await errorOf(() => s.lookupBookingByReference('', '0944000001')),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'The booking reference is required.',
    });
    expect(
      await errorOf(() =>
        s.lookupBookingByReference(reference, undefined as unknown as string),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'The phone number is required.',
    });
  });

  it('10 failed lookups for one phone lock that phone for every lookup; other phones still work', async () => {
    for (let i = 1; i <= 9; i++) {
      expect(
        await errorOf(() =>
          s.lookupBookingByReference(`BT-AAAAAAA${(i % 8) + 2}`, '0944000001'),
        ),
      ).toMatchObject({ status: 404 });
    }
    expect(
      await errorOf(() =>
        s.getBookingDetailByBookingNumber('000000', '0944000001'),
      ),
    ).toEqual(locked);

    // locked, even with the right reference or ticket, in either spelling
    expect(
      await errorOf(() =>
        s.lookupBookingByReference(reference, '+251944000001'),
      ),
    ).toEqual(locked);
    expect(
      await errorOf(() =>
        s.getBookingDetailByBookingNumber(childTicket, '0944000001'),
      ),
    ).toEqual(locked);

    expect(
      (await s.lookupBookingByReference(reference, '0944000002')).passengers,
    ).toHaveLength(1);
  });

  it('10 failed lookups for one reference or ticket number lock it for every phone', async () => {
    for (let i = 1; i <= 9; i++) {
      await errorOf(() =>
        s.lookupBookingByReference(
          reference,
          `09550000${String(i).padStart(2, '0')}`,
        ),
      );
    }
    expect(
      await errorOf(() => s.lookupBookingByReference(reference, '0955000010')),
    ).toEqual(locked);
    expect(
      await errorOf(() => s.lookupBookingByReference(reference, '0944000001')),
    ).toEqual(locked);

    for (let i = 1; i <= 9; i++) {
      await errorOf(() =>
        s.getBookingDetailByBookingNumber(
          adultTicket,
          `09660000${String(i).padStart(2, '0')}`,
        ),
      );
    }
    expect(
      await errorOf(() =>
        s.getBookingDetailByBookingNumber(adultTicket, '0966000010'),
      ),
    ).toEqual(locked);
    expect(
      await errorOf(() =>
        s.getBookingDetailByBookingNumber(adultTicket, '0944000002'),
      ),
    ).toEqual(locked);
    // another ticket number is not affected
    expect(
      (await s.getBookingDetailByBookingNumber(childTicket, '0944000001'))
        .passengerName,
    ).toBe('Child Passenger');
  });

  it('successful lookups are not counted', async () => {
    for (let i = 0; i < 25; i++) {
      await s.lookupBookingByReference(reference, '0944000001');
      await s.getBookingDetailByBookingNumber(childTicket, '0944000001');
    }
    expect([...redis.store.keys()]).toEqual([]);
  });

  it('the ticket lookup sends bookingStatus, the name the app reads', async () => {
    const ticket = await s.getBookingDetailByBookingNumber(
      adultTicket,
      '0944000002',
    );
    expect(ticket).toMatchObject({ bookingStatus: 'confirmed' });
    expect(ticket).not.toHaveProperty('BookingStatus');
  });
});

// ---------------------------------------------------------------- F28

describe('F28: guests book for themselves; signed-in passengers book for themselves or others', () => {
  const tripF = randomUUID();
  labelById.set(tripF, '<tripF>');
  const hana = randomUUID();
  const disabled = randomUUID();
  const hanaActor = { userId: hana, realm: 'PASSANGER' };

  const dto = (
    passengers: { fullName: string; phone?: string; seatNumber: string }[],
    contactPhone: string | null = '0977000009',
  ): CreateBookingDTO =>
    ({
      tripId: tripF,
      contactPersonName: contactPhone ? 'Guest Contact' : undefined,
      contactPersonPhone: contactPhone ?? undefined,
      passengers,
    }) as CreateBookingDTO;

  const order = (orderId: string) =>
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: orderId } } }),
    );

  const counts = () =>
    Promise.all([
      prisma.booking.count(),
      prisma.user.count(),
      prisma.payment.count(),
    ]);

  const bookingOf = (id: string) =>
    prisma.booking.findUniqueOrThrow({
      where: { id },
      include: { payments: true },
    });

  beforeAll(async () => {
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${tripF}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
              ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 400, 400, 8, 8, 0,
              'scheduled'::trips_status_enum, ${at('2026-05-01T08:00:00')}::timestamp,
              ${at('2026-05-01T14:00:00')}::timestamp, ${day(5)}::timestamp, ${day(5)}::timestamp)`;
    for (const seatNumber of ['1', '2', '3', '4', '5', '6', '7', '8']) {
      await prisma.$executeRaw`
        INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
        VALUES (${tripF}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
    }
    await prisma.user.createMany({
      data: [
        {
          id: hana,
          firstName: 'Hana',
          lastName: 'Bekele',
          phone: '0977000001',
          password: 'hash',
          passwordSet: true,
          role: 'PASSANGER',
          realm: 'PASSANGER',
        },
        {
          id: disabled,
          firstName: 'Off',
          lastName: 'Line',
          phone: '0977000002',
          password: 'hash',
          enabled: false,
          role: 'PASSANGER',
          realm: 'PASSANGER',
        },
      ],
    });
  });

  it('a guest may book several seats when every passenger has the contact phone or none', async () => {
    const before = await counts();
    expect(
      await errorOf(() =>
        s.createBooking(
          dto([
            { fullName: 'Guest', phone: '0977000009', seatNumber: '1' },
            { fullName: 'Friend', phone: '0977000010', seatNumber: '2' },
          ]),
        ),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        "Sign in to book for other people. Without an account, each passenger's phone must be the contact phone or left empty.",
    });
    expect(await counts()).toEqual(before);
    expect(mockedPost).not.toHaveBeenCalled();

    order('ORD-F28-1');
    const result = await s.createBooking(
      dto([
        { fullName: 'Guest', phone: '+251977000009', seatNumber: '1' },
        { fullName: 'Guest Child', seatNumber: '2' },
      ]),
    );
    expect(await bookingOf(result.booking.id)).toMatchObject({
      bookingType: 'self',
      contactName: 'Guest Contact',
      contactPhone: '0977000009',
    });
  });

  it('a staff token books as a guest (until the sales flow, F31)', async () => {
    const staff = { userId: ids.userDriver, realm: 'TRANSPORT_COMPANY' };
    expect(
      await errorOf(() =>
        s.createBooking(dto([{ fullName: 'X', seatNumber: '3' }], null), staff),
      ),
    ).toMatchObject({
      status: 400,
      message: 'The contact name and phone number are required.',
    });
    expect(
      await errorOf(() =>
        s.createBooking(
          dto([{ fullName: 'X', phone: '0977000011', seatNumber: '3' }]),
          staff,
        ),
      ),
    ).toMatchObject({ status: 400 });
  });

  it('a signed-in passenger is booker, payer and contact: self for themselves, proxy for anyone else', async () => {
    const usersBefore = await prisma.user.count();

    // only themselves (their phone) → self; the contact details sent are ignored
    order('ORD-F28-2');
    const self = await s.createBooking(
      dto([{ fullName: 'Hana Bekele', phone: '0977000001', seatNumber: '3' }]),
      hanaActor,
    );
    // themselves and someone else → proxy
    order('ORD-F28-3');
    const withFriend = await s.createBooking(
      dto([
        { fullName: 'Hana Bekele', phone: '0977000001', seatNumber: '4' },
        { fullName: 'Friend', seatNumber: '5' },
      ]),
      hanaActor,
    );
    // one other person → proxy
    order('ORD-F28-4');
    const other = await s.createBooking(
      dto([{ fullName: 'Mother', phone: '0977000003', seatNumber: '6' }]),
      hanaActor,
    );

    for (const [result, type] of [
      [self, 'self'],
      [withFriend, 'proxy'],
      [other, 'proxy'],
    ] as const) {
      const row = await bookingOf(result.booking.id);
      expect(row).toMatchObject({
        bookingType: type,
        bookerId: hana,
        contactName: 'Hana Bekele',
        contactPhone: '0977000001',
      });
      expect(row.payments.map((p) => p.payerId)).toEqual([hana]);
    }
    expect(mockedPost.mock.calls[0][1]).toMatchObject({
      customerName: 'Hana Bekele',
      customerPhoneNumber: '0977000001',
    });
    expect(await prisma.user.count()).toBe(usersBefore);
  });

  it('a disabled or deleted account is refused with 401; nothing is created', async () => {
    const before = await counts();
    for (const userId of [disabled, randomUUID()]) {
      expect(
        await errorOf(() =>
          s.createBooking(dto([{ fullName: 'X', seatNumber: '7' }]), {
            userId,
            realm: 'PASSANGER',
          }),
        ),
      ).toEqual({
        error: 'UnauthorizedException',
        status: 401,
        message: 'Your session is no longer valid. Please log in again.',
      });
    }
    expect(await counts()).toEqual(before);
  });

  it('a self booking sends only the passenger SMS; a proxy booking also tells the booker', async () => {
    await s.starpayCallback({ billRefNo: 'ORD-F28-2', status: 'PAID' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockedSendSMS.mock.calls).toHaveLength(1);
    expect(mockedSendSMS.mock.calls[0][0]).toBe('0977000001');
    expect(String(mockedSendSMS.mock.calls[0][1])).not.toContain('Booked by');

    mockedSendSMS.mockClear();
    await s.starpayCallback({ billRefNo: 'ORD-F28-4', status: 'PAID' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const ref = (await bookingByOrderF28('ORD-F28-4')).bookingReference;
    expect(
      mockedSendSMS.mock.calls.map(([to, message]) => [
        to,
        String(message).replace(/Ticket no\. = \d{6}/, 'Ticket no. = <ticket>'),
      ]),
    ).toEqual([
      [
        '0977000003',
        `Dear Mother. Booking ref. = ${ref}. Ticket no. = <ticket> and seat no. = 6. Booked by Hana Bekele.`,
      ],
      [
        '0977000001',
        `Your booking ${ref} is confirmed: 1 seat(s) (6) with Selam Bus, Addis Ababa -> Adama. Each passenger gets their ticket by SMS.`,
      ],
    ]);
  });

  const bookingByOrderF28 = (orderNumber: string) =>
    prisma.booking.findFirstOrThrow({ where: { orderNumber } });

  it("getMyBookings: the passenger's own bookings, newest first, paginated", async () => {
    const page1 = await s.getMyBookings(hana, { page: 1, limit: 2 });
    expect(page1.meta).toEqual({
      limit: 2,
      totalItems: 3,
      totalPages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
      page: 1,
    });
    const page2 = await s.getMyBookings(hana, { page: 2, limit: 2 });
    const all = [...page1.data, ...page2.data];
    expect(all.map((b) => b.passengers.map((p) => p.seat))).toEqual([
      ['6'],
      ['4', '5'],
      ['3'],
    ]);
    expect(all.map((b) => [b.bookingType, b.status])).toEqual([
      ['proxy', 'confirmed'],
      ['proxy', 'pending'],
      ['self', 'confirmed'],
    ]);
    // ticket numbers are random
    expect(
      norm({
        ...page2.data[0],
        passengers: page2.data[0].passengers.map((p) => ({
          ...p,
          ticketNumber: p.ticketNumber && '<ticket>',
        })),
      }),
    ).toMatchSnapshot();
    expect(all[0].passengers[0]).toMatchObject({
      passengerName: 'Mother',
      phone: '0977000003',
      ticketNumber: expect.stringMatching(/^\d{6}$/) as unknown as string,
    });

    // nobody else's bookings
    expect((await s.getMyBookings(disabled, {})).meta.totalItems).toBe(0);
  });
});
