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
import { DiscoveryService } from 'src/booking/discovery.service';
import {
  OperatorsQueryDto,
  PopularRoutesQueryDto,
} from 'src/dto/discovery.dto';
import { Agent } from 'https';
import { STARPAY_INTERMEDIATE_CA } from 'src/booking/starpay-ca';
import { ethiopianDayOf } from 'src/common/ethiopian-time';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  BookingService,
  returnUrlFor,
  tripBookingProblem,
} from 'src/booking/booking.service';
import { SeatInventoryService } from 'src/booking/seat-inventory.service';
import {
  BookingLookupLimiter,
  LOOKUP_LOCKED,
  LOOKUP_MAX_FAILURES,
} from 'src/booking/lookup-limiter';
import Redis from 'ioredis';
import { FakeRedis } from './support/fake-redis';
import {
  BookingCancellationService,
  refundRuleFor,
} from 'src/booking/booking-cancellation.service';
import { Prisma } from 'src/generated/prisma/client';
import {
  BOARDING_LOCKED,
  BoardingService,
  maskTicketNumber,
} from 'src/booking/boarding.service';
import {
  BOOKING_REFERENCE_PATTERN,
  drawBookingReference,
} from 'src/booking/booking-reference';
import { CreateBookingDTO } from 'src/dto/create-booking.dto';
import { SalesBookingDto, SalesShiftCloseDto } from 'src/dto/sales.dto';
import {
  SalesShiftService,
  SHIFT_ALREADY_CLOSED,
} from 'src/booking/sales-shift.service';
import {
  SALES_LOOKUP_NOT_FOUND,
  SalesService,
} from 'src/booking/sales.service';
import { TripChangesService } from 'src/booking/trip-changes.service';
import { SavedPassengersService } from 'src/booking/saved-passengers.service';
import {
  StarPayClient,
  type StarPayCreateOrderResponse,
} from 'src/booking/starpay.client';
import { ChapaClient, type ChapaVerification } from 'src/booking/chapa.client';
import { BookingStatus as AppBookingStatus } from 'src/enums/booking-status.enum';
import { Reflector } from '@nestjs/core';
import { ACCESS_KEY } from 'src/decorators/access.decorator';
import { NotificationController } from 'src/notification/notification.controller';
import { NotificationService } from 'src/notification/notification.service';
import {
  deliverDue,
  deliverQueued,
  queueSms,
  sendAndLog,
} from 'src/notification/outbox';
import { CreateBroadcastDto } from 'src/dto/notification.dto';
import { RatingService } from 'src/rating/rating.service';
import { RatingController } from 'src/rating/rating.controller';
import { ReportService } from 'src/report/report.service';
import { ReportController } from 'src/report/report.controller';
import { SearchTripsQueryDto } from 'src/dto/trip-search.dto';
import { TripService } from 'src/trip/trip.service';
import { TripController } from 'src/trip/trip.controller';
import { TripChangesController } from 'src/booking/trip-changes.controller';
import { BlockSeatsDto } from 'src/dto/seat-block.dto';
import { RespondToRatingDto, SubmitRatingDto } from 'src/dto/rating.dto';
import { ratingPageUrl, ratingPromptMessage } from 'src/rating/rating-prompts';
import { normalizeEthiopianPhone } from 'src/common/ethiopian-phone';
import {
  CreateSavedPassengerDto,
  UpdateSavedPassengerDto,
} from 'src/dto/saved-passenger.dto';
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
    new SavedPassengersService(client),
    new StarPayClient(),
    new ChapaClient(),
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
  '2099-03-10T08:00:00',
  '2099-03-10T14:00:00',
  '2099-03-11T08:00:00',
  '2099-03-11T14:00:00',
  '2099-03-10T23:00:00',
  '2099-03-11T05:00:00',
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
    // F30: random QR tokens
    if (/^[0-9a-f]{64}$/.test(value)) return '<qr token>';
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

// F51: a trip's route, bus and driver must belong to the trip's company. The
// base seed gives company 1 its fleet; any other company gets one route, bus
// and driver the first time a test puts a trip on it. The driver's account
// is disabled so it never counts as company staff (broadcasts, lists).
type Fleet = { route: string; bus: string; driver: string };
const fleets = new Map<string, Fleet>();
async function fleetOf(companyId: string): Promise<Fleet> {
  if (companyId === ids.company1) {
    return { route: ids.route1, bus: ids.bus1, driver: ids.driver1 };
  }
  const known = fleets.get(companyId);
  if (known) return known;
  const fleet = {
    route: randomUUID(),
    bus: randomUUID(),
    driver: randomUUID(),
  };
  const user = randomUUID();
  const tag = String(fleets.size + 1).padStart(4, '0');
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", email, phone, realm, role, "createdAt",
                       "updatedAt", "companyId", enabled)
    VALUES (${user}::uuid, 'Fleet', 'Driver', ${`fleet${tag}@x.test`}, ${`091999${tag}`},
            'TRANSPORT_COMPANY'::users_realm_enum, 'DRIVER'::users_role_enum, ${day(1)},
            ${day(1)}, ${companyId}::uuid, false)`;
  await prisma.$executeRaw`
    INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                       "seatLayout", "createdById", "createdAt", "updatedAt")
    VALUES (${fleet.bus}::uuid, ${companyId}::uuid, ${ids.model1}::uuid, ${`FL-${tag}`},
            ${`F${tag}`}, 'active', ${JSON.stringify(layout)}::json, ${ids.admin}::uuid,
            ${day(1)}, ${day(1)})`;
  await prisma.$executeRaw`
    INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass", status,
                         "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn",
                         "createdAt", "updatedAt")
    VALUES (${fleet.driver}::uuid, ${companyId}::uuid, ${user}::uuid, ${`L-FL-${tag}`}, 'C',
            'ACTIVE', ${ids.admin}::uuid, ${day(20)}, ${day(21)}, ${day(3)}, ${day(3)})`;
  await prisma.$executeRaw`
    INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                        "destinationTerminalId", description, distance, price, stops, "isActive",
                        "estimatedDurationMinutes", "createdById", "createdAt", "updatedAt")
    VALUES (${fleet.route}::uuid, ${companyId}::uuid, ${ids.cityAddis}::uuid,
            ${ids.terminalAddis}::uuid, ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid,
            'Express', 100, 350.5, '[]'::json, true, 360, ${ids.admin}::uuid, ${day(5)},
            ${day(5)})`;
  fleets.set(companyId, fleet);
  return fleet;
}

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
  it('searchTrips: bookable trips between two cities on a date (F34: not the cancelled one)', async () => {
    const result = norm(
      (
        await s.searchTrips({
          departureCityId: ids.cityAddis,
          arrivalCityId: ids.cityAdama,
          departureDate: '2099-03-10',
        } as never)
      ).data,
    ) as Row[];
    expect(result.map((t) => t.id)).toMatchSnapshot();
    expect(result[0]).toMatchSnapshot();
  });

  it('F36: the search day is an Ethiopian day (tripD leaves 2099-03-10 23:00 UTC, 02:00 on the 11th in Addis Ababa)', async () => {
    const found = async (departureDate: string) =>
      (
        (
          await s.searchTrips({
            departureCityId: ids.cityAddis,
            arrivalCityId: ids.cityAdama,
            departureDate,
          } as never)
        ).data as { id: string }[]
      ).map((t) => t.id);
    expect(await found('2099-03-10')).toEqual([ids.tripA]);
    expect(await found('2099-03-11')).toEqual([ids.tripD, ids.tripB]);
    // the web app sends a browser Date.toString()
    expect(
      await found('Wed Mar 11 2099 00:00:00 GMT+0300 (East Africa Time)'),
    ).toEqual([ids.tripD, ids.tripB]);
    await expect(
      s.searchTrips({
        departureCityId: ids.cityAddis,
        arrivalCityId: ids.cityAdama,
        departureDate: 'undefined',
      } as never),
    ).rejects.toThrow('departureDate must be a date.');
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
    // StarPay's TLS agent: Node's roots plus the intermediate StarPay's
    // servers leave out (starpay-ca.ts); checked here, kept out of the snapshot
    const [url, body, { httpsAgent, ...options }] = mockedPost.mock
      .calls[0] as [string, unknown, { httpsAgent: Agent }];
    expect(httpsAgent).toBeInstanceOf(Agent);
    expect(httpsAgent.options.ca).toContain(STARPAY_INTERMEDIATE_CA);
    expect(
      JSON.parse(
        JSON.stringify(norm([url, body, options])).replace(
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
    // F48: search results also carry the company's public rating
    expect(
      Object.keys(trip.company as Row)
        .filter((key) => key !== 'rating')
        .sort(),
    ).toEqual(COMPANY_PUBLIC_KEYS);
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
      // the plate as a whole JSON string, so a random uuid with "aa-1" in it
      // cannot match
      /password|licen[cs]e|commission|"AA-1"/i,
    );
  };

  it('searchTrips and getTripDetail: no driver, the company profile, the bus without its plate', async () => {
    const [found] = (
      await s.searchTrips({
        departureCityId: ids.cityAddis,
        arrivalCityId: ids.cityAdama,
        departureDate: '2099-03-10',
      } as never)
    ).data as Row[];
    expectPublicTrip(found);
    expect((found.company as Row).rating).toEqual({ average: null, count: 0 });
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

    // the trip page shows what one seat costs before booking
    expect((await s.getTripDetail(ids.tripD)).pricing).toEqual({
      fare: '250.00',
      platformFee: '18.75',
      total: '268.75',
      gateway: 'starpay',
      // StarPay has no gateway fee row: none shown.
      gatewayFeeType: null,
      gatewayFeeValue: null,
    });
    // Chapa adds its own fee on top: its enabled gateway_fees row (seeded at
    // 2.5 %) is sent for the seat page's estimate (decisions 2026-12-29).
    const gatewayBefore = process.env.PAYMENT_GATEWAY;
    process.env.PAYMENT_GATEWAY = 'chapa';
    try {
      expect((await s.getTripDetail(ids.tripD)).pricing).toMatchObject({
        gateway: 'chapa',
        gatewayFeeType: 'percentage',
        gatewayFeeValue: '2.50',
      });
      // A disabled fee is not shown; an enabled StarPay fee would be.
      await prisma.gatewayFee.updateMany({ data: { enabled: false } });
      expect((await s.getTripDetail(ids.tripD)).pricing).toMatchObject({
        gateway: 'chapa',
        gatewayFeeType: null,
        gatewayFeeValue: null,
      });
    } finally {
      await prisma.gatewayFee.updateMany({
        where: { gateway: 'chapa' },
        data: { enabled: true },
      });
      if (gatewayBefore === undefined) delete process.env.PAYMENT_GATEWAY;
      else process.env.PAYMENT_GATEWAY = gatewayBefore;
    }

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
      `Confirmation SMS failed for order ${orderNumber}; it will be retried`,
    );
    expect(
      await prisma.booking.findUniqueOrThrow({
        where: { id: seat.bookingId! },
        select: { status: true },
      }),
    ).toEqual({ status: 'confirmed' });
    // F44: both recorded; the failed one is due again in a minute
    const messages = await prisma.notification.findMany({
      where: { bookingId: seat.bookingId! },
      select: { status: true, attempts: true, nextAttemptAt: true },
      orderBy: { status: 'asc' },
    });
    expect(messages.map((m) => [m.status, m.attempts]).sort()).toEqual([
      ['pending', 1],
      ['sent', 1],
    ]);
    const retry = messages.find((m) => m.status === 'pending')!.nextAttemptAt!;
    expect(retry.getTime() - Date.now()).toBeGreaterThan(50_000);
    expect(retry.getTime() - Date.now()).toBeLessThanOrEqual(60_000);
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
      tripId: ids.tripA,
      seats: ['1', '2'],
    });
    // the receipt lines add up to the total
    const cents = (v: string) => Math.round(Number(v) * 100);
    expect(cents(result.fare) + cents(result.platformFee)).toBe(
      cents(result.totalAmount),
    );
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
              'scheduled'::trips_status_enum, ${at('2099-04-01T08:00:00')}::timestamp,
              ${at('2099-04-01T14:00:00')}::timestamp, ${day(5)}::timestamp, ${day(5)}::timestamp)`;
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
      customerPhoneNumber: '+251944000001',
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
      customerPhoneNumber: '+251944000009',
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
        cancelled: false,
        boarded: false,
        qrToken: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown as string,
      },
      {
        passengerName: 'Adult Passenger',
        seat: '2',
        ticketNumber: adultTicket,
        cancelled: false,
        boarded: false,
        qrToken: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown as string,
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
        cancelled: false,
        boarded: false,
        qrToken: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown as string,
      },
    ]);
    // F30: each passenger gets the same token from either phone
    expect(byAdult.passengers[0].qrToken).toBe(byContact.passengers[1].qrToken);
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
              'scheduled'::trips_status_enum, ${at('2099-05-01T08:00:00')}::timestamp,
              ${at('2099-05-01T14:00:00')}::timestamp, ${day(5)}::timestamp, ${day(5)}::timestamp)`;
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

  it('a guest books several seats: self when every passenger has the contact phone or none', async () => {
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

  it("a guest may give another passenger's own phone (user decision 2026-12-28): proxy, phones kept", async () => {
    order('ORD-F28-1B');
    const result = await s.createBooking(
      dto(
        [
          { fullName: 'Guest', phone: '0977000020', seatNumber: '7' },
          { fullName: 'Friend', phone: '+251977000021', seatNumber: '8' },
        ],
        '0977000020',
      ),
    );
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: result.booking.id },
      include: { passengers: { include: { passenger: true } } },
    });
    expect(booking).toMatchObject({
      bookingType: 'proxy',
      contactName: 'Guest Contact',
      contactPhone: '0977000020',
    });
    expect(
      booking.passengers
        .map((p) => [p.seatNumber, p.passenger.phoneNumber])
        .sort(),
    ).toEqual([
      ['7', '0977000020'],
      ['8', '0977000021'],
    ]);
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
  });

  it('a signed-in passenger is booker, payer and contact: self for themselves, proxy for anyone else', async () => {
    const usersBefore = await prisma.user.count();

    // only themselves (their phone) → self; the contact details sent are ignored
    order('ORD-F28-2');
    const self = await s.createBooking(
      dto([{ fullName: 'Hana Bekele', phone: '0977000001', seatNumber: '3' }]),
      hanaActor,
    );
    // themselves and someone else → proxy (F41: Hana is already on this trip,
    // so her phone is left out here; it would identify her twice)
    order('ORD-F28-3');
    const withFriend = await s.createBooking(
      dto([
        { fullName: 'Hana Bekele', seatNumber: '4' },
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
      customerPhoneNumber: '+251977000001',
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

  it('getMyBooking: one own booking by id, as in the list; anyone else’s is 404', async () => {
    const [listed] = (await s.getMyBookings(hana, { page: 1, limit: 1 })).data;
    const one = await s.getMyBooking(hana, listed.id);
    expect(one).toEqual(listed);
    expect(one.trip).toMatchObject({
      originTerminal: expect.any(String) as unknown as string,
      destinationTerminal: expect.any(String) as unknown as string,
    });
    expect(one.passengers[0].qrToken).toMatch(/^[0-9a-f]{64}$/);

    for (const [user, id] of [
      [disabled, listed.id],
      [hana, randomUUID()],
    ]) {
      expect(await errorOf(() => s.getMyBooking(user, id))).toMatchObject({
        status: 404,
        message: 'Booking not found.',
      });
    }
  });
});

// ---------------------------------------------------------------- F29

describe('F29: cancellation by the booker; refunds collected at the company', () => {
  const hour = 3_600_000;
  const trips = {
    far: randomUUID(), // 48 h away: policy tier 24 h → 80 %
    near: randomUUID(), // 5 h away: policy tier 2.5 h → 50 %
    late: randomUUID(), // 90 min away: no policy tier left → 0 %
    noPolicy: randomUUID(), // 90 min away, company without a policy: BR02 → 50 %
    gone: randomUUID(), // departed an hour ago
  };
  const booker = randomUUID();
  const other = randomUUID();
  const admin1 = randomUUID();
  const sales1 = randomUUID();
  const admin2 = randomUUID();
  const asBooker = { userId: booker, realm: 'PASSANGER' };
  const staff = (
    userId: string,
    companyId: string,
    role = 'COMPANY_ADMIN',
  ) => ({
    userId,
    role,
    realm: 'TRANSPORT_COMPANY',
    companyId,
  });
  const superAdmin = {
    userId: ids.admin,
    role: 'SUPER_ADMIN',
    realm: 'SYSTEM',
  };
  let c: BookingCancellationService;
  let orderCount = 0;

  /** A paid (confirmed) booking by the signed-in booker; returns its row. */
  const paidBooking = async (
    tripId: string,
    passengers: { fullName: string; phone?: string; seatNumber: string }[],
  ) => {
    const order = `ORD-F29-${++orderCount}`;
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: order } } }),
    );
    await s.createBooking({ tripId, passengers } as CreateBookingDTO, asBooker);
    await s.starpayCallback({ billRefNo: order, status: 'PAID' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    mockedSendSMS.mockClear();
    return prisma.booking.findFirstOrThrow({
      where: { orderNumber: order },
      include: { passengers: { orderBy: { seatNumber: 'asc' } } },
    });
  };

  const seatsOf = (tripId: string) =>
    prisma.tripSeat.findMany({
      where: { tripId },
      orderBy: { seatNumber: 'asc' },
      select: { seatNumber: true, status: true },
    });
  const counters = (tripId: string) =>
    prisma.trip.findUniqueOrThrow({
      where: { id: tripId },
      select: { availableSeats: true, bookedSeats: true },
    });
  const fareOf = (p: {
    totalAmount: Prisma.Decimal;
    platformFee: Prisma.Decimal;
  }) => p.totalAmount.minus(p.platformFee);
  const smsTo = () =>
    mockedSendSMS.mock.calls.map(([to, message]) => [
      String(to),
      String(message),
    ]);

  beforeAll(async () => {
    c = new BookingCancellationService(
      prisma,
      new SeatInventoryService(),
      s,
      redis as unknown as Redis,
    );
    const now = Date.now();
    for (const [id, companyId, offset] of [
      [trips.far, ids.company1, 48],
      [trips.near, ids.company1, 5],
      [trips.late, ids.company1, 1.5],
      [trips.noPolicy, ids.company2, 1.5],
      [trips.gone, ids.company1, -1],
    ] as const) {
      const dep = new Date(now + offset * hour);
      const arr = new Date(now + (offset + 6) * hour);
      const fleet = await fleetOf(companyId);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${companyId}::uuid, ${fleet.route}::uuid, ${fleet.bus}::uuid,
                ${fleet.driver}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 4, 4, 0,
                'scheduled'::trips_status_enum, ${dep}::timestamp, ${arr}::timestamp,
                ${day(5)}::timestamp, ${day(5)}::timestamp)`;
      for (const seatNumber of ['1', '2', '3', '4']) {
        await prisma.$executeRaw`
          INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
      }
    }
    await prisma.user.createMany({
      data: [
        [
          booker,
          'Bona',
          'Booker',
          '0978000001',
          'PASSANGER',
          'PASSANGER',
          null,
        ],
        [
          other,
          'Other',
          'Person',
          '0978000002',
          'PASSANGER',
          'PASSANGER',
          null,
        ],
        [
          admin1,
          'Admin',
          'One',
          '0978000011',
          'COMPANY_ADMIN',
          'TRANSPORT_COMPANY',
          ids.company1,
        ],
        [
          sales1,
          'Sales',
          'One',
          '0978000012',
          'SALES',
          'TRANSPORT_COMPANY',
          ids.company1,
        ],
        [
          admin2,
          'Admin',
          'Two',
          '0978000021',
          'COMPANY_ADMIN',
          'TRANSPORT_COMPANY',
          ids.company2,
        ],
      ].map(([id, firstName, lastName, phone, role, realm, companyId]) => ({
        id: id!,
        firstName: firstName!,
        lastName: lastName!,
        phone: phone!,
        role: role as 'PASSANGER',
        realm: realm as 'PASSANGER',
        companyId,
      })),
    });
  });

  it('refundRuleFor: the company tier for the hours left, else the BR02 bands', () => {
    const tiers = [
      {
        id: 't24',
        hoursBeforeDeparture: new Prisma.Decimal(24),
        refundPercentage: new Prisma.Decimal(80),
      },
      {
        id: 't2.5',
        hoursBeforeDeparture: new Prisma.Decimal(2.5),
        refundPercentage: new Prisma.Decimal(50),
      },
    ];
    const rule = (h: number, t = tiers) => {
      const r = refundRuleFor(h, t);
      return [r.rule, r.refundPercentage.toString(), r.tierId];
    };
    expect(rule(48)).toEqual(['company_policy', '80', 't24']);
    expect(rule(24)).toEqual(['company_policy', '80', 't24']);
    expect(rule(23.9)).toEqual(['company_policy', '50', 't2.5']);
    expect(rule(2.5)).toEqual(['company_policy', '50', 't2.5']);
    expect(rule(2.4)).toEqual(['company_policy', '0', null]);
    expect(rule(5, [])).toEqual(['BR02', '80', null]);
    expect(rule(2, [])).toEqual(['BR02', '80', null]);
    expect(rule(1.99, [])).toEqual(['BR02', '50', null]);
    expect(rule(1, [])).toEqual(['BR02', '50', null]);
    expect(rule(0.99, [])).toEqual(['BR02', '0', null]);
  });

  it('the booker cancels chosen seats, then the rest: 80 % of the fare, the fee kept, seats freed', async () => {
    const booking = await paidBooking(trips.far, [
      { fullName: 'Bona Booker', phone: '0978000001', seatNumber: '1' },
      { fullName: 'Friend One', phone: '0978000101', seatNumber: '2' },
      { fullName: 'Friend Two', seatNumber: '3' },
    ]);
    expect(await counters(trips.far)).toEqual({
      availableSeats: 1,
      bookedSeats: 3,
    });

    const first = await c.cancelOwnBooking(
      booker,
      booking.bookingReference.toLowerCase(),
      ['2'],
    );
    const seat2 = booking.passengers[1];
    expect(first).toEqual({
      bookingReference: booking.bookingReference,
      bookingStatus: 'confirmed',
      cancelledSeats: ['2'],
      refund: {
        refundReference: expect.stringMatching(
          /^RF-[A-HJKMNP-Z2-9]{8}$/,
        ) as unknown as string,
        status: 'pending',
        refundPercentage: '80',
        originalAmount: seat2.totalAmount.toFixed(2),
        refundAmount: fareOf(seat2).times(0.8).toFixed(2),
        collectFrom: 'Selam Bus',
      },
    });
    const ref1 = first.refund!.refundReference;
    expect(await seatsOf(trips.far)).toEqual([
      { seatNumber: '1', status: 'BOOKED' },
      { seatNumber: '2', status: 'AVAILABLE' },
      { seatNumber: '3', status: 'BOOKED' },
      { seatNumber: '4', status: 'AVAILABLE' },
    ]);
    expect(await counters(trips.far)).toEqual({
      availableSeats: 2,
      bookedSeats: 2,
    });
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { refundReference: ref1 },
      include: { passengers: { select: { seatNumber: true } } },
    });
    expect(refund).toMatchObject({
      bookingId: booking.id,
      requestedById: booker,
      reason: 'cancellation',
      platformFeeRefunded: new Prisma.Decimal(0),
      metadata: {
        seats: ['2'],
        refundPercentage: '80',
        rule: 'company_policy',
        channel: 'account',
      },
      passengers: [{ seatNumber: '2' }],
    });
    expect(refund.paymentId).toBe(
      (
        await prisma.payment.findFirstOrThrow({
          where: { bookingId: booking.id },
        })
      ).id,
    );
    // the booker gets the refund details; the passenger with their own phone is told
    expect(smsTo()).toEqual([
      [
        '0978000001',
        `Booking ${booking.bookingReference}: seat(s) 2 cancelled. Refund ${fareOf(seat2).times(0.8).toFixed(2)} ETB: collect it from Selam Bus with refund ref. ${ref1} and this phone.`,
      ],
      [
        '0978000101',
        `Dear Friend One. Your ticket no. ${seat2.ticketNumber} for seat 2 (booking ${booking.bookingReference}) has been cancelled.`,
      ],
    ]);
    // the cancelled seat shows as cancelled in the lookups
    expect(
      (
        await s.getBookingDetailByBookingNumber(
          seat2.ticketNumber!,
          '0978000101',
        )
      ).bookingStatus,
    ).toBe('cancelled');
    expect(
      (
        await s.lookupBookingByReference(booking.bookingReference, '0978000001')
      ).passengers.map((p) => [p.seat, p.cancelled]),
    ).toEqual([
      ['1', false],
      ['2', true],
      ['3', false],
    ]);

    // the same seat again; a seat not in the booking; another user
    expect(
      await errorOf(() =>
        c.cancelOwnBooking(booker, booking.bookingReference, ['2']),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'Seat 2 is not an active seat of this booking.',
    });
    expect(
      await errorOf(() =>
        c.cancelOwnBooking(booker, booking.bookingReference, []),
      ),
    ).toMatchObject({
      status: 400,
      message: 'Choose at least one seat to cancel.',
    });
    expect(
      await errorOf(() => c.cancelOwnBooking(other, booking.bookingReference)),
    ).toEqual({
      error: 'NotFoundException',
      status: 404,
      message: 'Booking not found.',
    });

    // the rest: the booking is cancelled
    mockedSendSMS.mockClear();
    const rest = await c.cancelOwnBooking(booker, booking.bookingReference);
    expect(rest).toMatchObject({
      bookingStatus: 'cancelled',
      cancelledSeats: ['1', '3'],
    });
    expect(
      await prisma.booking.findUniqueOrThrow({
        where: { id: booking.id },
        select: { status: true, cancellationReason: true },
      }),
    ).toEqual({
      status: 'cancelled',
      cancellationReason: 'Cancelled by the booker',
    });
    expect(await counters(trips.far)).toEqual({
      availableSeats: 4,
      bookedSeats: 0,
    });
    // a passenger without a phone of their own, or with the contact phone, gets no extra SMS
    expect(smsTo().map(([to]) => to)).toEqual(['0978000001']);
    expect(
      await errorOf(() => c.cancelOwnBooking(booker, booking.bookingReference)),
    ).toMatchObject({
      status: 409,
      message: 'This booking is already cancelled.',
    });
  });

  it("keeps the booker's optional reason with the cancellation, the refund and the audit", async () => {
    const booking = await paidBooking(trips.far, [
      { fullName: 'Bona Booker', seatNumber: '1' },
    ]);
    await c.cancelOwnBooking(
      booker,
      booking.bookingReference,
      undefined,
      'earlier_departure',
    );
    const row = await prisma.booking.findUniqueOrThrow({
      where: { id: booking.id },
      select: {
        cancellationReason: true,
        refunds: { select: { reasonDescription: true } },
      },
    });
    expect(row).toEqual({
      cancellationReason: 'Cancelled by the booker: Found an earlier departure',
      refunds: [
        {
          reasonDescription:
            'Cancelled by the booker: Found an earlier departure',
        },
      ],
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: booking.id, action: 'booking.cancelled' },
      select: { details: true },
    });
    expect(audit.details).toMatchObject({ reason: 'earlier_departure' });
  });

  it('by reference: a code to the contact phone, then the cancellation (5 h before: 50 %)', async () => {
    const booking = await paidBooking(trips.near, [
      { fullName: 'Bona Booker', seatNumber: '1' },
    ]);
    const reply = {
      message:
        'If the details match a booking, a code has been sent to its contact phone.',
    };

    // the wrong phone: the same reply, no SMS
    expect(
      await c.requestCancellationCode(booking.bookingReference, '0978000002'),
    ).toEqual(reply);
    expect(mockedSendSMS).not.toHaveBeenCalled();
    redis.store.clear();

    expect(
      await c.requestCancellationCode(
        booking.bookingReference,
        '+251978000001',
      ),
    ).toEqual(reply);
    const [[to, message]] = smsTo();
    expect(to).toBe('0978000001');
    const code = /is (\d{6})\./.exec(message)![1];
    expect(message).toBe(
      `Your code to cancel booking ${booking.bookingReference} is ${code}. It expires in 5 minutes.`,
    );
    expect(
      await errorOf(() =>
        c.requestCancellationCode(booking.bookingReference, '0978000001'),
      ),
    ).toMatchObject({
      status: 429,
    });

    const invalid = {
      error: 'UnauthorizedException',
      status: 401,
      message: 'The code is invalid or has expired.',
    };
    expect(
      await errorOf(() =>
        c.confirmCancellation(
          booking.bookingReference,
          '0978000001',
          code === '000000' ? '111111' : '000000',
        ),
      ),
    ).toEqual(invalid);
    // the right code with a phone that is not the contact phone
    expect(
      await errorOf(() =>
        c.confirmCancellation(booking.bookingReference, '0978000002', code),
      ),
    ).toEqual(invalid);

    const result = await c.confirmCancellation(
      booking.bookingReference,
      '0978000001',
      code,
    );
    expect(result.refund).toMatchObject({
      refundPercentage: '50',
      refundAmount: fareOf(booking.passengers[0]).times(0.5).toFixed(2),
    });
    // the code works once
    expect(
      await errorOf(() =>
        c.confirmCancellation(booking.bookingReference, '0978000001', code),
      ),
    ).toEqual(invalid);
    expect(
      (
        await prisma.refund.findFirstOrThrow({
          where: { bookingId: booking.id },
        })
      ).metadata,
    ).toMatchObject({ channel: 'sms_code' });
  });

  it('90 min before: the company policy gives nothing (closed at once); without a policy BR02 gives 50 %', async () => {
    const late = await paidBooking(trips.late, [
      { fullName: 'Bona Booker', seatNumber: '1' },
    ]);
    const none = await c.cancelOwnBooking(booker, late.bookingReference);
    expect(none.refund).toMatchObject({
      status: 'processed',
      refundAmount: '0.00',
      refundPercentage: '0',
    });
    expect(smsTo()).toEqual([
      [
        '0978000001',
        `Booking ${late.bookingReference}: seat(s) 1 cancelled. No refund is due under the cancellation policy.`,
      ],
    ]);
    expect(await seatsOf(trips.late)).toContainEqual({
      seatNumber: '1',
      status: 'AVAILABLE',
    });

    const br02 = await paidBooking(trips.noPolicy, [
      { fullName: 'Bona Booker', seatNumber: '1' },
    ]);
    expect(br02.cancellationPolicyId).toBeNull();
    const half = await c.cancelOwnBooking(booker, br02.bookingReference);
    expect(half.refund).toMatchObject({
      status: 'pending',
      refundPercentage: '50',
      refundAmount: fareOf(br02.passengers[0]).times(0.5).toFixed(2),
      collectFrom: 'Sky Bus',
    });
    expect(
      (await prisma.refund.findFirstOrThrow({ where: { bookingId: br02.id } }))
        .metadata,
    ).toMatchObject({ rule: 'BR02' });
  });

  it('an unpaid booking is cancelled whole, without a refund; only as a whole', async () => {
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: 'ORD-F29-UNPAID' } } }),
    );
    const created = await s.createBooking(
      {
        tripId: trips.near,
        passengers: [
          { fullName: 'Bona Booker', seatNumber: '2' },
          { fullName: 'Friend', seatNumber: '3' },
        ],
      } as CreateBookingDTO,
      asBooker,
    );
    const ref = created.booking.bookingReference;
    expect(
      await errorOf(() => c.cancelOwnBooking(booker, ref, ['2'])),
    ).toMatchObject({
      status: 400,
      message: 'An unpaid booking can only be cancelled as a whole.',
    });
    expect(await c.cancelOwnBooking(booker, ref)).toEqual({
      bookingReference: ref,
      bookingStatus: 'cancelled',
      cancelledSeats: ['2', '3'],
      refund: null,
    });
    expect(
      await prisma.booking.findUniqueOrThrow({
        where: { id: created.booking.id },
        select: {
          status: true,
          payments: { select: { status: true } },
          refunds: { select: { id: true } },
        },
      }),
    ).toEqual({
      status: 'cancelled',
      payments: [{ status: 'cancelled' }],
      refunds: [],
    });
    expect(await seatsOf(trips.near)).toEqual(
      ['1', '2', '3', '4'].map((seatNumber) => ({
        seatNumber,
        status: 'AVAILABLE',
      })),
    );
    expect(mockedSendSMS).not.toHaveBeenCalled();
    // a PAID callback after that is flagged, as for an expired booking
    expect(
      await s.starpayCallback({ billRefNo: 'ORD-F29-UNPAID', status: 'PAID' }),
    ).toEqual({
      received: true,
      outcome: 'review_required',
    });
  });

  it('a departed or cancelled trip cannot be cancelled', async () => {
    const booking = await paidBooking(trips.near, [
      { fullName: 'Bona Booker', seatNumber: '4' },
    ]);
    await prisma.trip.update({
      where: { id: trips.near },
      data: { status: 'cancelled' },
    });
    expect(
      await errorOf(() => c.cancelOwnBooking(booker, booking.bookingReference)),
    ).toMatchObject({
      status: 409,
      message:
        'The trip was cancelled or has ended; this booking can no longer be cancelled online.',
    });
    await prisma.trip.update({
      where: { id: trips.near },
      data: { status: 'scheduled', departureTime: new Date(Date.now() - hour) },
    });
    expect(
      await errorOf(() => c.cancelOwnBooking(booker, booking.bookingReference)),
    ).toMatchObject({
      status: 409,
      message:
        'The trip has already departed; this booking can no longer be cancelled.',
    });
  });

  it("company staff see their company's refunds; a super admin sees all", async () => {
    const refs = async (actor: object, status?: string) =>
      (await c.listRefunds(actor, { status, limit: 100 })).data.map(
        (r) => r.trip.company,
      );
    expect(new Set(await refs(staff(admin1, ids.company1)))).toEqual(
      new Set(['Selam Bus']),
    );
    expect(new Set(await refs(staff(sales1, ids.company1, 'SALES')))).toEqual(
      new Set(['Selam Bus']),
    );
    expect(await refs(staff(admin2, ids.company2))).toEqual(['Sky Bus']);
    expect(new Set(await refs(superAdmin))).toEqual(
      new Set(['Selam Bus', 'Sky Bus']),
    );
    expect(
      (
        await c.listRefunds(staff(admin1, ids.company1), { status: 'pending' })
      ).data.every((r) => r.status === 'pending'),
    ).toBe(true);
    expect(
      await errorOf(() => c.listRefunds(superAdmin, { status: 'paid' })),
    ).toMatchObject({
      status: 400,
    });
  });

  it('collecting a refund: the booker gets a code; staff record it with the reference, phone and code', async () => {
    // the 80 % refund of seat 2 on the far trip; the booking is fully cancelled
    const refund = await prisma.refund.findFirstOrThrow({
      where: { status: 'pending', booking: { trip: { id: trips.far } } },
      orderBy: { createdAt: 'asc' },
      include: { booking: { select: { bookingReference: true } } },
    });
    const ref = refund.refundReference;
    const notFound = {
      error: 'NotFoundException',
      status: 404,
      message: 'Refund not found.',
    };

    // wrong phone, another company: the same 404, no SMS, and no cooldown
    // used up for the staff who can collect it (no store reset in between)
    expect(
      await errorOf(() =>
        c.requestCollectionCode(staff(admin1, ids.company1), ref, '0978000002'),
      ),
    ).toEqual(notFound);
    expect(
      await errorOf(() =>
        c.requestCollectionCode(staff(admin2, ids.company2), ref, '0978000001'),
      ),
    ).toEqual(notFound);
    expect(mockedSendSMS).not.toHaveBeenCalled();

    expect(
      await c.requestCollectionCode(
        staff(sales1, ids.company1, 'SALES'),
        ref,
        '+251978000001',
      ),
    ).toEqual({
      message: "A code has been sent to the booker's phone.",
    });
    const [[to, message]] = smsTo();
    const code = /is (\d{6})\./.exec(message)![1];
    expect([to, message]).toEqual([
      '0978000001',
      `Your code to collect refund ${ref} of ${refund.refundAmount.toFixed(2)} ETB from Selam Bus is ${code}. Give it to the staff only at the counter. It expires in 5 minutes.`,
    ]);

    expect(
      await errorOf(() =>
        c.markRefundPaid(
          staff(admin1, ids.company1),
          ref,
          '0978000001',
          code === '000000' ? '111111' : '000000',
        ),
      ),
    ).toMatchObject({ status: 401 });
    const paid = await c.markRefundPaid(
      staff(admin1, ids.company1),
      ref,
      '0978000001',
      code,
    );
    expect(paid).toMatchObject({
      refundReference: ref,
      status: 'processed',
      refundAmount: refund.refundAmount.toFixed(2),
      seats: ['2'],
      booking: { bookingReference: refund.booking.bookingReference },
    });
    expect(
      await prisma.refund.findUniqueOrThrow({
        where: { id: refund.id },
        select: { approvedBy: true, processedAt: true },
      }),
    ).toEqual({
      approvedBy: admin1,
      processedAt: expect.any(Date) as unknown as Date,
    });
    // the other refund of the booking (seats 1 and 3) is still pending
    expect(
      (
        await prisma.payment.findFirstOrThrow({
          where: { bookingId: refund.bookingId },
        })
      ).status,
    ).toBe('partially_refunded');
    // paid once only
    expect(
      await errorOf(() =>
        c.markRefundPaid(staff(admin1, ids.company1), ref, '0978000001', code),
      ),
    ).toEqual(notFound);

    // the second refund: now every seat is cancelled and every refund paid
    const second = await prisma.refund.findFirstOrThrow({
      where: { bookingId: refund.bookingId, status: 'pending' },
    });
    redis.store.clear();
    mockedSendSMS.mockClear();
    await c.requestCollectionCode(
      staff(admin1, ids.company1),
      second.refundReference,
      '0978000001',
    );
    const code2 = /is (\d{6})\./.exec(smsTo()[0][1])![1];
    await c.markRefundPaid(
      staff(admin1, ids.company1),
      second.refundReference,
      '0978000001',
      code2,
    );
    expect(
      (
        await prisma.payment.findFirstOrThrow({
          where: { bookingId: refund.bookingId },
        })
      ).status,
    ).toBe('refunded');
  });
});

describe('F30: boarding by QR token or ticket number; crew access; trip completion', () => {
  const hour = 3_600_000;
  const trips = {
    soon: randomUUID(), // departs in 3 h
    departed: randomUUID(), // departed 1 h ago: credentials still valid
    old: randomUUID(), // departed 3 h ago: credentials expired
    other: randomUUID(), // company 2
  };
  const rider = randomUUID();
  const conductor = randomUUID();
  const idleConductor = randomUUID();
  const sales = randomUUID();
  const conductor2 = randomUUID();
  const admin1 = randomUUID();
  const admin2 = randomUUID();
  const asRider = { userId: rider, realm: 'PASSANGER' };
  const crew = (userId: string, role: string, companyId = ids.company1) => ({
    userId,
    role,
    realm: 'TRANSPORT_COMPANY',
    companyId,
  });
  const driver = crew(ids.userDriver, 'DRIVER');
  const cond = crew(conductor, 'CONDUCTOR');
  const idle = crew(idleConductor, 'CONDUCTOR');
  const adm1 = crew(admin1, 'COMPANY_ADMIN');
  const adm2 = crew(admin2, 'COMPANY_ADMIN', ids.company2);
  let b: BoardingService;
  /** Status and message of the error the call throws. */
  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  let orderCount = 0;

  const paidBooking = async (
    tripId: string,
    passengers: { fullName: string; phone?: string; seatNumber: string }[],
  ) => {
    const order = `ORD-F30-${++orderCount}`;
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: order } } }),
    );
    await s.createBooking({ tripId, passengers } as CreateBookingDTO, asRider);
    await s.starpayCallback({ billRefNo: order, status: 'PAID' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    mockedSendSMS.mockClear();
    return prisma.booking.findFirstOrThrow({
      where: { orderNumber: order },
      include: { passengers: { orderBy: { seatNumber: 'asc' } } },
    });
  };

  beforeAll(async () => {
    b = new BoardingService(prisma, redis as unknown as Redis);
    const now = Date.now();
    for (const [id, companyId, offset] of [
      [trips.soon, ids.company1, 3],
      [trips.departed, ids.company1, -1],
      [trips.old, ids.company1, -3],
      [trips.other, ids.company2, 3],
    ] as const) {
      const dep = new Date(now + offset * hour);
      const arr = new Date(now + (offset + 6) * hour);
      const fleet = await fleetOf(companyId);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${companyId}::uuid, ${fleet.route}::uuid, ${fleet.bus}::uuid,
                ${fleet.driver}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 4, 4, 0,
                'scheduled'::trips_status_enum, ${dep}::timestamp, ${arr}::timestamp,
                ${day(5)}::timestamp, ${day(5)}::timestamp)`;
      for (const seatNumber of ['1', '2', '3', '4']) {
        await prisma.$executeRaw`
          INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
      }
    }
    const users: [string, string, string, string, string | null][] = [
      [rider, 'Rita', '0978000301', 'PASSANGER', null],
      [conductor, 'Cona', '0978000311', 'CONDUCTOR', ids.company1],
      [idleConductor, 'Idle', '0978000312', 'CONDUCTOR', ids.company1],
      [sales, 'Sami', '0978000313', 'SALES', ids.company1],
      [admin1, 'Adam', '0978000314', 'COMPANY_ADMIN', ids.company1],
      [conductor2, 'Cora', '0978000321', 'CONDUCTOR', ids.company2],
      [admin2, 'Abel', '0978000322', 'COMPANY_ADMIN', ids.company2],
    ];
    await prisma.user.createMany({
      data: users.map(([id, firstName, phone, role, companyId]) => ({
        id,
        firstName,
        lastName: 'Crew',
        phone,
        role: role as 'PASSANGER',
        realm: (role === 'PASSANGER'
          ? 'PASSANGER'
          : 'TRANSPORT_COMPANY') as 'PASSANGER',
        companyId,
      })),
    });
  });

  it('a paid seat gets its own QR token; lookups show it until the seat is cancelled', async () => {
    const booking = await paidBooking(trips.soon, [
      { fullName: 'Rita Crew', phone: '0978000301', seatNumber: '1' },
      { fullName: 'Guest Two', seatNumber: '2' },
    ]);
    const [p1, p2] = booking.passengers;
    expect(p1.boardingToken).toMatch(/^[0-9a-f]{64}$/);
    expect(p2.boardingToken).toMatch(/^[0-9a-f]{64}$/);
    expect(p1.boardingToken).not.toBe(p2.boardingToken);

    const byTicket = await s.getBookingDetailByBookingNumber(
      p1.ticketNumber!,
      '0978000301',
    );
    expect(byTicket.qrToken).toBe(p1.boardingToken);
    const byRef = await s.lookupBookingByReference(
      booking.bookingReference,
      '0978000301',
    );
    expect(byRef.passengers.map((p) => [p.seat, p.qrToken, p.boarded])).toEqual(
      [
        ['1', p1.boardingToken, false],
        ['2', p2.boardingToken, false],
      ],
    );

    const c = new BookingCancellationService(
      prisma,
      new SeatInventoryService(),
      s,
      redis as unknown as Redis,
    );
    await c.cancelOwnBooking(rider, booking.bookingReference, ['2']);
    const mine = await s.getMyBookings(rider, { page: 1, limit: 10 });
    const row = mine.data.find(
      (x) => x.bookingReference === booking.bookingReference,
    )!;
    expect(row.passengers.map((p) => [p.seat, p.qrToken, p.cancelled])).toEqual(
      [
        ['1', p1.boardingToken, false],
        ['2', null, true],
      ],
    );
  });

  it('the company admin assigns a conductor of the company; anyone else is refused', async () => {
    expect(await b.assignConductor(adm1, trips.soon, conductor)).toEqual({
      tripId: trips.soon,
      conductor: { id: conductor, name: 'Cona Crew' },
    });
    const notConductor = {
      status: 400,
      message:
        'The conductor must be an enabled conductor or checker of your company.',
    };
    expect(
      await failure(() => b.assignConductor(adm1, trips.soon, sales)),
    ).toEqual(notConductor);
    expect(
      await failure(() => b.assignConductor(adm1, trips.soon, conductor2)),
    ).toEqual(notConductor);
    expect(
      await failure(() => b.assignConductor(adm2, trips.soon, conductor2)),
    ).toEqual({ status: 404, message: 'Trip not found.' });
    for (const tripId of [trips.departed, trips.old]) {
      await b.assignConductor(adm1, tripId, conductor);
    }

    expect(await b.assignConductor(adm1, trips.soon, null)).toEqual({
      tripId: trips.soon,
      conductor: null,
    });
    await b.assignConductor(adm1, trips.soon, conductor);
  });

  it('only the assigned crew and the company admin see the trip', async () => {
    const notFound = { status: 404, message: 'Trip not found.' };
    expect(await failure(() => b.getManifest(idle, trips.soon, {}))).toEqual(
      notFound,
    );
    expect(await failure(() => b.getManifest(adm2, trips.soon, {}))).toEqual(
      notFound,
    );
    expect(
      await failure(() =>
        b.getManifest(
          crew(conductor, 'CONDUCTOR', ids.company2),
          trips.soon,
          {},
        ),
      ),
    ).toEqual(notFound);
    expect(
      await failure(() => b.getManifest(crew(sales, 'SALES'), trips.soon, {})),
    ).toEqual(notFound);
    for (const actor of [driver, cond, adm1]) {
      expect((await b.getManifest(actor, trips.soon, {})).trip.id).toBe(
        trips.soon,
      );
    }

    const mine = await b.listCrewTrips(cond, {});
    expect(mine.data.map((t) => t.id).sort()).toEqual(
      [trips.soon, trips.departed, trips.old].sort(),
    );
    expect((await b.listCrewTrips(idle, {})).data).toEqual([]);
  });

  it('the schedule lists the crew member’s trips of every status for a range of Ethiopian days (decisions 2026-12-31)', async () => {
    const day = (offsetDays: number) =>
      ethiopianDayOf(new Date(Date.now() + offsetDays * 24 * hour));
    const week = await b.schedule(cond, day(-1), day(1));
    expect(week).toMatchObject({ from: day(-1), to: day(1) });
    expect(week.data.map((t) => t.id).sort()).toEqual(
      [trips.soon, trips.departed, trips.old].sort(),
    );
    // Soonest first, with counts and the completion time.
    const times = week.data.map((t) => t.departureTime.getTime());
    expect(times).toEqual([...times].sort((x, y) => x - y));
    expect(week.data[0]).toHaveProperty('passengers');
    expect(week.data[0]).toHaveProperty('boarded');
    expect(week.data[0]).toHaveProperty('completedAt');
    // Another crew member, another company's trips or days outside: none.
    expect((await b.schedule(idle, day(-1), day(1))).data).toEqual([]);
    expect((await b.schedule(cond, day(5), day(6))).data).toEqual([]);

    const badRequest = { status: 400 };
    for (const [from, to] of [
      [day(1), day(-1)],
      [day(0), day(31)],
      ['2026-02-30', '2026-03-01'],
      ['yesterday', day(0)],
    ]) {
      expect(await failure(() => b.schedule(cond, from, to))).toMatchObject(
        badRequest,
      );
    }
  });

  it('the manifest lists paid seats with the last two digits of each ticket number', async () => {
    const manifest = await b.getManifest(cond, trips.soon, {});
    const seat1 = await prisma.bookingPassenger.findFirstOrThrow({
      where: { tripId: trips.soon, seatNumber: '1' },
      include: { booking: true, passenger: true },
    });
    expect(manifest.passengers).toBe(1);
    expect(manifest.boarded).toBe(0);
    // Driver app (2026-12-31): the trip list carries the same counts.
    const listed = (await b.listCrewTrips(cond, {})).data.find(
      (t) => t.id === trips.soon,
    );
    expect(listed).toMatchObject({
      passengers: 1,
      boarded: 0,
      departedAt: null,
    });
    expect(listed).toHaveProperty('totalSeats');
    expect(listed).toHaveProperty('busModel');
    expect(listed).toHaveProperty('originTerminal');
    expect(manifest.data).toEqual([
      {
        seat: '1',
        passengerName: 'Rita Crew',
        // Driver app (user decision 2026-12-31): full phone and reference.
        phone: seat1.passenger.phoneNumber,
        bookingReference: seat1.booking.bookingReference,
        bookingType: seat1.booking.bookingType,
        bookedBy:
          seat1.booking.bookingType === 'proxy'
            ? seat1.booking.contactName
            : null,
        ticketNumber: `••••${seat1.ticketNumber!.slice(-2)}`,
        boarded: false,
        boardedAt: null,
      },
    ]);
    expect(maskTicketNumber('123456')).toBe('••••56');
    expect(maskTicketNumber(null)).toBeNull();
  });

  it('verify, then board by ticket number or QR token: once, and never a cancelled seat', async () => {
    await prisma.trip.update({
      where: { id: trips.departed },
      data: { departureTime: new Date(Date.now() + hour) },
    });
    const booking = await paidBooking(trips.departed, [
      { fullName: 'Rita Crew', phone: '0978000302', seatNumber: '1' },
      { fullName: 'Guest Two', seatNumber: '2' },
      { fullName: 'Guest Three', seatNumber: '3' },
    ]);
    // booked while the trip was in the future; now it has departed
    await prisma.trip.update({
      where: { id: trips.departed },
      data: { departureTime: new Date(Date.now() - hour) },
    });
    const [p1, p2, p3] = booking.passengers;

    const check = await b.verify(cond, trips.departed, {
      ticketNumber: p1.ticketNumber!,
    });
    expect(check).toMatchObject({
      seat: '1',
      passengerName: 'Rita Crew',
      boarded: false,
      canBoard: true,
      reason: null,
    });
    // Driver app (user decision 2026-12-31): phone and reference, as listed.
    expect(check.bookingReference).toBe(booking.bookingReference);
    expect(check.phone).toMatch(/978000302$/);
    expect(
      (
        await prisma.bookingPassenger.findUniqueOrThrow({
          where: { id: p1.id },
        })
      ).isBoarded,
    ).toBe(false);

    const boarded = await b.board(cond, trips.departed, {
      ticketNumber: p1.ticketNumber!,
    });
    expect(boarded).toMatchObject({ seat: '1', boarded: true });
    const row = await prisma.bookingPassenger.findUniqueOrThrow({
      where: { id: p1.id },
    });
    expect(row).toMatchObject({ isBoarded: true, boardedById: conductor });
    expect(row.boardedAt).toBeInstanceOf(Date);

    // the same passenger again, by number or by QR
    for (const credential of [
      { ticketNumber: p1.ticketNumber! },
      { qrToken: p1.boardingToken! },
    ]) {
      expect(
        await failure(() => b.board(driver, trips.departed, credential)),
      ).toEqual({
        status: 409,
        message: `This passenger already boarded at ${row.boardedAt!.toISOString()}.`,
      });
    }

    // QR, upper case as some scanners give it
    expect(
      await b.board(adm1, trips.departed, {
        qrToken: p2.boardingToken!.toUpperCase(),
      }),
    ).toMatchObject({ seat: '2', boarded: true });

    // QR of another trip
    const elsewhere = await prisma.bookingPassenger.findFirstOrThrow({
      where: { tripId: trips.soon, seatNumber: '1' },
    });
    expect(
      await failure(() =>
        b.verify(cond, trips.departed, { qrToken: elsewhere.boardingToken! }),
      ),
    ).toEqual({ status: 409, message: 'This ticket is for another trip.' });

    // a boarded seat cannot be cancelled
    const c = new BookingCancellationService(
      prisma,
      new SeatInventoryService(),
      s,
      redis as unknown as Redis,
    );
    await prisma.trip.update({
      where: { id: trips.departed },
      data: { departureTime: new Date(Date.now() + hour) },
    });
    expect(
      await failure(() =>
        c.cancelOwnBooking(rider, booking.bookingReference, ['1']),
      ),
    ).toEqual({
      status: 409,
      message:
        'Already boarded: seat(s) 1. A boarded seat can no longer be cancelled.',
    });
    expect(
      await failure(() => c.cancelOwnBooking(rider, booking.bookingReference)),
    ).toEqual({
      status: 409,
      message:
        'Already boarded: seat(s) 1, 2. A boarded seat can no longer be cancelled.',
    });
    await c.cancelOwnBooking(rider, booking.bookingReference, ['3']);
    await prisma.trip.update({
      where: { id: trips.departed },
      data: { departureTime: new Date(Date.now() - hour) },
    });
    expect(
      await b.verify(cond, trips.departed, { ticketNumber: p3.ticketNumber! }),
    ).toMatchObject({
      canBoard: false,
      reason:
        'This ticket is not valid: the booking is not paid or was cancelled.',
    });
    expect(
      await failure(() =>
        b.board(cond, trips.departed, { qrToken: p3.boardingToken! }),
      ),
    ).toEqual({
      status: 409,
      message:
        'This ticket is not valid: the booking is not paid or was cancelled.',
    });

    const manifest = await b.getManifest(cond, trips.departed, {});
    expect([manifest.passengers, manifest.boarded]).toEqual([2, 2]);
  });

  it('two crew members boarding the same passenger at once: exactly one succeeds', async () => {
    await prisma.trip.update({
      where: { id: trips.departed },
      data: { departureTime: new Date(Date.now() + hour) },
    });
    const booking = await paidBooking(trips.departed, [
      { fullName: 'Rita Crew', phone: '0978000303', seatNumber: '4' },
    ]);
    const [p] = booking.passengers;
    const results = await Promise.allSettled([
      b.board(cond, trips.departed, { ticketNumber: p.ticketNumber! }),
      b.board(driver, trips.departed, { qrToken: p.boardingToken! }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const rejected = results.find((r) => r.status === 'rejected');
    expect((rejected!.reason as Error).message).toMatch(/already boarded/);
  });

  it('unknown ticket numbers lock the crew member out of lookups on the trip', async () => {
    redis.store.clear();
    const known = new Set(
      (
        await prisma.bookingPassenger.findMany({
          where: { tripId: trips.departed },
          select: { ticketNumber: true },
        })
      ).map((x) => x.ticketNumber),
    );
    const unknown = Array.from({ length: 40 }, (_, i) =>
      String(100000 + i * 7919).slice(0, 6),
    ).filter((n) => !known.has(n));
    for (let i = 0; i < 9; i++) {
      expect(
        await failure(() =>
          b.verify(cond, trips.departed, { ticketNumber: unknown[i] }),
        ),
      ).toEqual({ status: 404, message: 'No ticket of this trip matches.' });
    }
    expect(
      await failure(() =>
        b.verify(cond, trips.departed, { ticketNumber: unknown[9] }),
      ),
    ).toEqual({ status: 429, message: BOARDING_LOCKED });
    const any = [...known][0]!;
    expect(
      await failure(() => b.board(cond, trips.departed, { ticketNumber: any })),
    ).toEqual({ status: 429, message: BOARDING_LOCKED });
    // another crew member is not locked
    expect(
      (await b.verify(driver, trips.departed, { ticketNumber: any })).seat,
    ).toBeDefined();
    expect(
      await failure(() =>
        b.verify(driver, trips.departed, {
          ticketNumber: any,
          qrToken: 'a'.repeat(64),
        }),
      ),
    ).toEqual({
      status: 400,
      message: 'Give either qrToken or ticketNumber, not both.',
    });
    redis.store.clear();
  });

  it('a credential expires two hours after departure', async () => {
    await prisma.trip.update({
      where: { id: trips.old },
      data: { departureTime: new Date(Date.now() + hour) },
    });
    const booking = await paidBooking(trips.old, [
      { fullName: 'Rita Crew', phone: '0978000304', seatNumber: '1' },
    ]);
    await prisma.trip.update({
      where: { id: trips.old },
      data: { departureTime: new Date(Date.now() - 3 * hour) },
    });
    const [p] = booking.passengers;
    expect(
      await b.verify(cond, trips.old, { ticketNumber: p.ticketNumber! }),
    ).toMatchObject({
      canBoard: false,
      reason: 'The ticket expired two hours after departure.',
    });
    expect(
      await failure(() =>
        b.board(cond, trips.old, { ticketNumber: p.ticketNumber! }),
      ),
    ).toEqual({
      status: 409,
      message: 'The ticket expired two hours after departure.',
    });
  });

  it('completing the trip: only after departure, once; bookings completed, credentials end', async () => {
    expect(await failure(() => b.completeTrip(cond, trips.soon))).toEqual({
      status: 409,
      message: 'The trip has not departed yet.',
    });
    await prisma.trip.update({
      where: { id: trips.departed },
      data: { departureTime: new Date(Date.now() - hour) },
    });
    expect(await failure(() => b.completeTrip(idle, trips.departed))).toEqual({
      status: 404,
      message: 'Trip not found.',
    });

    // Decision 2026-12-31: the crew starts the departure first, once.
    expect(await failure(() => b.completeTrip(driver, trips.departed))).toEqual(
      {
        status: 409,
        message: 'Start the departure before marking the trip arrived.',
      },
    );
    expect(await failure(() => b.departTrip(idle, trips.departed))).toEqual({
      status: 404,
      message: 'Trip not found.',
    });
    const departed = await b.departTrip(driver, trips.departed);
    expect(departed).toMatchObject({ tripId: trips.departed });
    expect(await failure(() => b.departTrip(cond, trips.departed))).toEqual({
      status: 409,
      message: 'The trip has already departed.',
    });
    expect(
      await prisma.trip.findUniqueOrThrow({
        where: { id: trips.departed },
        select: { departedAt: true, departedById: true },
      }),
    ).toEqual({
      departedAt: departed.departedAt,
      departedById: ids.userDriver,
    });
    expect(
      await prisma.auditLog.count({
        where: { entityId: trips.departed, action: 'trip.departed' },
      }),
    ).toBe(1);

    const before = await b.dashboard(driver);
    const condBefore = await b.dashboard(cond);
    const done = await b.completeTrip(driver, trips.departed);
    // The driver app's counts: one more trip, its boarded passengers.
    expect(await b.dashboard(driver)).toMatchObject({
      totalTrips: before.totalTrips + 1,
      tripsThisMonth: before.tripsThisMonth + 1,
      passengersServed: before.passengersServed + 3,
      passengersThisMonth: before.passengersThisMonth + 3,
    });
    expect((await b.dashboard(cond)).totalTrips).toBe(
      condBefore.totalTrips + 1,
    );
    // F45: its rating prompts are sent after commit.
    await new Promise((resolve) => setTimeout(resolve, 50));
    mockedSendSMS.mockClear();
    expect(done).toMatchObject({
      tripId: trips.departed,
      status: 'completed',
      bookingsCompleted: 2,
      boarded: 3,
      notBoarded: 0,
    });
    const trip = await prisma.trip.findUniqueOrThrow({
      where: { id: trips.departed },
    });
    expect(trip).toMatchObject({
      status: 'completed',
      completedById: ids.userDriver,
    });
    expect(
      await prisma.booking.findMany({
        where: { tripId: trips.departed },
        select: { status: true },
      }),
    ).toEqual(
      expect.arrayContaining([{ status: 'completed' }]) as unknown as {
        status: string;
      }[],
    );
    expect(
      await prisma.booking.count({
        where: { tripId: trips.departed, status: 'confirmed' },
      }),
    ).toBe(0);

    expect(await failure(() => b.completeTrip(cond, trips.departed))).toEqual({
      status: 409,
      message: 'The trip is already completed.',
    });
    const seat = await prisma.bookingPassenger.findFirstOrThrow({
      where: { tripId: trips.departed, seatNumber: '1' },
    });
    expect(
      await failure(() =>
        b.board(cond, trips.departed, { ticketNumber: seat.ticketNumber! }),
      ),
    ).toEqual({
      status: 409,
      message: 'The trip is completed; the ticket is no longer valid.',
    });
    expect(
      await failure(() => b.assignConductor(adm1, trips.departed, null)),
    ).toEqual({
      status: 409,
      message:
        'The trip is cancelled or completed; its crew can no longer change.',
    });
    expect(
      (await b.listCrewTrips(cond, {})).data.map((t) => t.id),
    ).not.toContain(trips.departed);
  });
});

describe('F31: sales staff sell their company trips, by StarPay or cash', () => {
  const hour = 3_600_000;
  const trips = {
    mine: randomUUID(),
    theirs: randomUUID(),
    gone: randomUUID(),
  };
  const seller = randomUUID();
  const seller2 = randomUUID();
  const asSeller = {
    userId: seller,
    role: 'SALES',
    realm: 'TRANSPORT_COMPANY',
    companyId: ids.company1,
  };
  const asSeller2 = { ...asSeller, userId: seller2, companyId: ids.company2 };
  let sales: SalesService;
  let tripDay = '';

  const sale = (
    tripId: string,
    payment: 'starpay' | 'cash',
    seats: string[],
  ): SalesBookingDto => ({
    tripId,
    payment,
    contactPersonName: 'Counter Customer',
    contactPersonPhone: '+251978000401',
    passengers: seats.map((seatNumber, i) => ({
      fullName: `Walk In ${seatNumber}`,
      // the first has no phone of their own; the others have their own
      ...(i === 0 ? {} : { phone: `09780004${10 + i}` }),
      seatNumber,
      idNumber: '',
    })),
  });
  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };

  beforeAll(async () => {
    sales = new SalesService(
      prisma,
      s,
      new BookingCancellationService(
        prisma,
        new SeatInventoryService(),
        s,
        redis as unknown as Redis,
      ),
      new BookingLookupLimiter(redis as unknown as Redis),
    );
    const now = Date.now();
    for (const [id, companyId, offset] of [
      [trips.mine, ids.company1, 24],
      [trips.theirs, ids.company2, 24],
      [trips.gone, ids.company1, -2],
    ] as const) {
      const dep = new Date(now + offset * hour);
      if (id === trips.mine) tripDay = ethiopianDayOf(dep);
      const arr = new Date(now + (offset + 6) * hour);
      const fleet = await fleetOf(companyId);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${companyId}::uuid, ${fleet.route}::uuid, ${fleet.bus}::uuid,
                ${fleet.driver}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 6, 6, 0,
                'scheduled'::trips_status_enum, ${dep}::timestamp, ${arr}::timestamp,
                ${day(5)}::timestamp, ${day(5)}::timestamp)`;
      for (const seatNumber of ['1', '2', '3', '4', '5', '6']) {
        await prisma.$executeRaw`
          INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
      }
    }
    await prisma.user.createMany({
      data: [
        [seller, '0978000431', ids.company1],
        [seller2, '0978000432', ids.company2],
      ].map(([id, phone, companyId]) => ({
        id: id,
        firstName: 'Sales',
        lastName: 'Person',
        phone: phone,
        role: 'SALES' as const,
        realm: 'TRANSPORT_COMPANY' as const,
        companyId,
      })),
    });
  });

  it('StarPay: seats held, the order carries the customer phone for the USSD push; the callback confirms', async () => {
    mockedPost.mockClear();
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: 'ORD-F31-1' } } }),
    );
    const result = await sales.createBooking(
      asSeller,
      sale(trips.mine, 'starpay', ['1', '2']),
    );
    expect(result.booking.status).toBe('pending');

    const [, body] = mockedPost.mock.calls[0] as [
      string,
      { customerName: string; customerPhoneNumber: string; amount: number },
    ];
    expect([body.customerName, body.customerPhoneNumber]).toEqual([
      'Counter Customer',
      '+251978000401',
    ]);

    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: result.booking.id },
      include: { payments: true, booker: true },
    });
    expect(booking).toMatchObject({
      status: 'pending',
      createdById: seller,
      bookingType: 'proxy',
      contactName: 'Counter Customer',
      contactPhone: '0978000401',
      orderNumber: 'ORD-F31-1',
    });
    expect(booking.booker!.phone).toBe('0978000401');
    expect(booking.payments).toMatchObject([
      {
        status: 'pending',
        paymentChannel: 'agent',
        paymentMethod: null,
        payerId: booking.bookerId,
      },
    ]);

    mockedSendSMS.mockClear();
    await s.starpayCallback({ billRefNo: 'ORD-F31-1', status: 'PAID' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      (await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } }))
        .status,
    ).toBe('confirmed');
    // seat 1 has no phone: its ticket goes to the customer; seat 2 to its own
    // phone; the customer also gets the booker confirmation
    expect(mockedSendSMS.mock.calls.map(([to]) => String(to)).sort()).toEqual([
      '0978000401',
      '0978000401',
      '0978000411',
    ]);
  });

  it('cash: confirmed at once with tickets and QR tokens, recorded as cash at the counter; no StarPay call', async () => {
    mockedPost.mockClear();
    mockedSendSMS.mockClear();
    const result = await sales.createBooking(
      asSeller,
      sale(trips.mine, 'cash', ['3']),
    );
    expect(result).toEqual({
      booking: {
        id: expect.any(String) as unknown as string,
        bookingReference: expect.stringMatching(
          BOOKING_REFERENCE_PATTERN,
        ) as unknown as string,
        status: 'confirmed',
        totalAmount: expect.any(String) as unknown as string,
        payment: 'cash',
      },
    });
    expect(mockedPost).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockedSendSMS.mock.calls.map(([to]) => String(to))).toEqual([
      '0978000401',
    ]);

    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: result.booking.id },
      include: { payments: true, passengers: true },
    });
    expect(booking).toMatchObject({
      status: 'confirmed',
      createdById: seller,
      bookingType: 'self',
      orderNumber: null,
    });
    expect(booking.paymentTime).toBeInstanceOf(Date);
    expect(booking.payments).toMatchObject([
      {
        status: 'completed',
        paymentMethod: 'cash',
        paymentChannel: 'agent',
        amount: booking.totalAmount,
      },
    ]);
    expect(booking.payments[0].paymentCompletedAt).toBeInstanceOf(Date);
    expect(booking.passengers[0].ticketNumber).toMatch(/^\d{6}$/);
    expect(booking.passengers[0].boardingToken).toMatch(/^[0-9a-f]{64}$/);
    expect(
      await prisma.tripSeat.findFirstOrThrow({
        where: { tripId: trips.mine, seatNumber: '3' },
        select: { status: true, bookingId: true },
      }),
    ).toEqual({ status: 'BOOKED', bookingId: booking.id });
  });

  it('a taken seat, another company trip or a seller without a company: nothing is sold', async () => {
    const before = await prisma.booking.count({
      where: { createdById: seller },
    });
    expect(
      await failure(() =>
        sales.createBooking(asSeller, sale(trips.mine, 'cash', ['3', '4'])),
      ),
    ).toMatchObject({ status: 409 });
    expect(
      await prisma.tripSeat.findFirstOrThrow({
        where: { tripId: trips.mine, seatNumber: '4' },
        select: { status: true },
      }),
    ).toEqual({ status: 'AVAILABLE' });
    expect(
      await failure(() =>
        sales.createBooking(asSeller, sale(trips.theirs, 'cash', ['1'])),
      ),
    ).toEqual({ status: 404, message: 'Invalid trip' });
    // F34: nor a departed trip
    expect(
      await failure(() =>
        sales.createBooking(asSeller, sale(trips.gone, 'cash', ['1'])),
      ),
    ).toEqual({ status: 409, message: 'This trip has already departed.' });
    expect(
      await failure(() =>
        sales.createBooking(
          { ...asSeller, companyId: null },
          sale(trips.mine, 'cash', ['5']),
        ),
      ),
    ).toEqual({
      status: 403,
      message: 'Your account is not linked to a company.',
    });
    expect(await prisma.booking.count({ where: { createdById: seller } })).toBe(
      before,
    );
  });

  it('the sale needs the customer and a payment choice', async () => {
    const errors = async (body: object) =>
      (await validate(plainToInstance(SalesBookingDto, body))).flatMap((e) =>
        Object.values(e.constraints ?? {}),
      );
    const { payment, ...noPayment } = sale(trips.mine, 'cash', ['5']);
    void payment;
    expect(await errors(noPayment)).toEqual([
      'payment must be starpay or cash',
    ]);
    expect(await errors({ ...noPayment, payment: 'card' })).toEqual([
      'payment must be starpay or cash',
    ]);
    const { contactPersonPhone, ...noPhone } = sale(trips.mine, 'cash', ['5']);
    void contactPersonPhone;
    expect(
      await failure(() =>
        sales.createBooking(asSeller, noPhone as SalesBookingDto),
      ),
    ).toEqual({
      status: 400,
      message: 'The contact name and phone number are required.',
    });
  });

  it("trips: only the seller's company, not departed, by day and cities", async () => {
    const all = await sales.listTrips(asSeller, { limit: 100 });
    const listed = all.data.map((t) => t.id);
    expect(listed).toContain(trips.mine);
    expect(listed).not.toContain(trips.theirs);
    expect(listed).not.toContain(trips.gone);
    const onDay = await sales.listTrips(asSeller, {
      date: tripDay,
      originCityId: ids.cityAddis,
      limit: 100,
    });
    expect(onDay.data.find((t) => t.id === trips.mine)).toMatchObject({
      origin: 'Addis Ababa',
      fare: '500.00',
      availableSeats: 3,
      totalSeats: 6,
    });
    // Mobile sales dashboard (2027-01-01): the coach class (or null).
    expect(onDay.data.find((t) => t.id === trips.mine)).toHaveProperty(
      'busClass',
    );
    // Mobile trips page (2027-01-01): terminals, and a delay only when delayed.
    const mine = onDay.data.find((t) => t.id === trips.mine);
    expect(typeof mine?.originTerminal).toBe('string');
    expect(typeof mine?.destinationTerminal).toBe('string');
    for (const trip of onDay.data) {
      if (trip.status !== 'delayed') {
        expect(trip.delayMinutes).toBeNull();
        expect(trip.delayReason).toBeNull();
      }
    }
    expect(
      (
        await sales.listTrips(asSeller, {
          originCityId: ids.cityAdama,
          limit: 100,
        })
      ).data.map((t) => t.id),
    ).not.toContain(trips.mine);
    expect(
      (await sales.listTrips(asSeller2, { limit: 100 })).data.map((t) => t.id),
    ).toEqual(expect.arrayContaining([trips.theirs]) as unknown as string[]);
  });

  it('my bookings: only those the seller made, newest first', async () => {
    const mine = await sales.listMyBookings(asSeller, {});
    expect(mine.meta.totalItems).toBe(2);
    expect(mine.data.map((b) => [b.payment, b.status])).toEqual([
      ['cash', 'confirmed'],
      ['starpay', 'confirmed'],
    ]);
    expect(mine.data[1]).toMatchObject({
      customer: { name: 'Counter Customer', phone: '0978000401' },
      passengers: [
        { seat: '1', passengerName: 'Walk In 1', phone: null },
        { seat: '2', passengerName: 'Walk In 2', phone: '0978000411' },
      ],
    });
    expect((await sales.listMyBookings(asSeller2, {})).data).toEqual([]);
  });

  it('my bookings carry the gateway; one booking shows its full ticket numbers, to its seller only', async () => {
    const mine = await sales.listMyBookings(asSeller, {});
    expect(mine.data.map((b) => b.paymentGateway)).toEqual(['cash', 'starpay']);
    expect(mine.data[0].trip).toMatchObject({
      origin: 'Addis Ababa',
      destination: 'Adama',
      busNumber: expect.any(String) as unknown as string,
    });

    const ref = mine.data[1].bookingReference;
    const one = await sales.getMyBooking(asSeller, ref.toLowerCase());
    // The detail adds each seat's QR token (mobile sales checkout, 2027-01-01).
    expect(one).toEqual({
      ...mine.data[1],
      passengers: mine.data[1].passengers.map((p, i) => ({
        ...p,
        qrToken: one.passengers[i].qrToken,
      })),
    });
    expect(one.passengers.map((p) => p.qrToken)).toEqual(
      one.status === 'confirmed'
        ? [
            expect.stringMatching(/^[0-9a-f]{64}$/),
            expect.stringMatching(/^[0-9a-f]{64}$/),
          ]
        : [null, null],
    );
    expect(one.passengers.map((p) => p.ticketNumber)).toEqual([
      expect.stringMatching(/^\d{6}$/),
      expect.stringMatching(/^\d{6}$/),
    ]);
    for (const [actor, reference] of [
      [asSeller2, ref],
      [{ ...asSeller, userId: seller2 }, ref],
      [asSeller, 'BT-ZZZZZZZZ'],
      [asSeller, 'nonsense'],
    ] as const) {
      expect(await failure(() => sales.getMyBooking(actor, reference))).toEqual(
        { status: 404, message: 'Booking not found.' },
      );
    }
  });

  it("ticket lookup: the company's bookings by reference or number with a matching phone; numbers masked; failures limited", async () => {
    redis.store.clear();
    const [, sold] = (await sales.listMyBookings(asSeller, {})).data;
    const ref = sold.bookingReference;
    const [seat1, seat2] = sold.passengers;
    const ending = (n: string | null) => n!.slice(-3);

    // the booker's phone: every seat; masked numbers only
    expect(
      await sales.lookupTicket(asSeller, {
        query: ref.toLowerCase(),
        phone: '+251978000401',
      }),
    ).toEqual([
      {
        bookingReference: ref,
        status: 'confirmed',
        bookedBy: 'Counter Customer',
        soldByYou: true,
        trip: {
          origin: 'Addis Ababa',
          destination: 'Adama',
          departureTime: expect.any(Date) as unknown as Date,
          busNumber: expect.any(String) as unknown as string,
        },
        passengers: [
          {
            passengerName: 'Walk In 1',
            seat: '1',
            ticketEnding: ending(seat1.ticketNumber),
            cancelled: false,
            boarded: false,
          },
          {
            passengerName: 'Walk In 2',
            seat: '2',
            ticketEnding: ending(seat2.ticketNumber),
            cancelled: false,
            boarded: false,
          },
        ],
      },
    ]);
    // a passenger's own phone: their seat only; another seller of the same company sees it too
    const colleague = { ...asSeller, userId: seller2 };
    const own = await sales.lookupTicket(colleague, {
      query: ref,
      phone: '0978000411',
    });
    expect(
      own.map((m) => [m.soldByYou, m.passengers.map((p) => p.seat)]),
    ).toEqual([[false, ['2']]]);
    // by ticket number, typed with a space
    const number = seat2.ticketNumber!;
    expect(
      (
        await sales.lookupTicket(asSeller, {
          query: `${number.slice(0, 3)} ${number.slice(3)}`,
          phone: '0978000411',
        })
      ).map((m) => [m.bookingReference, m.passengers.map((p) => p.seat)]),
    ).toEqual([[ref, ['2']]]);
    expect(JSON.stringify(own)).not.toContain(number);

    // another company, a wrong phone, an unknown number: the same 404
    for (const [actor, query, phone] of [
      [asSeller2, ref, '0978000401'],
      [asSeller, ref, '0911111111'],
      [
        asSeller,
        seat1.ticketNumber === '000000' ? '000001' : '000000',
        '0978000401',
      ],
    ] as const) {
      expect(
        await failure(() => sales.lookupTicket(actor, { query, phone })),
      ).toEqual({ status: 404, message: SALES_LOOKUP_NOT_FOUND });
    }
    expect(
      await failure(() =>
        sales.lookupTicket(asSeller, { query: 'BT-1', phone: '0978000401' }),
      ),
    ).toEqual({
      status: 400,
      message: 'Enter a booking reference or a 6-digit ticket number.',
    });
    expect(
      await failure(() =>
        sales.lookupTicket(asSeller, {
          query: [ref, ref],
          phone: '0978000401',
        }),
      ),
    ).toMatchObject({ status: 400 });

    // F27 limits: repeated failures for one phone lock it, even for a right reference
    redis.store.clear();
    let last: { status?: number } = {};
    for (let i = 0; i < LOOKUP_MAX_FAILURES; i++) {
      last = await failure(() =>
        sales.lookupTicket(asSeller, {
          query: 'BT-ZZZZZZZZ',
          phone: '0978000401',
        }),
      );
    }
    expect(last).toEqual({ status: 429, message: LOOKUP_LOCKED });
    expect(
      await failure(() =>
        sales.lookupTicket(asSeller, { query: ref, phone: '0978000401' }),
      ),
    ).toEqual({ status: 429, message: LOOKUP_LOCKED });
    redis.store.clear();
  });

  it('dashboard: tickets sold and their fare (no service fee) by payment, for the period', async () => {
    // F36: the Ethiopian day
    const today = ethiopianDayOf(new Date());
    expect(await sales.dashboard(asSeller, {})).toEqual({
      from: today,
      to: today,
      ticketsSold: 3,
      fareTotal: '1500.00',
      byPayment: {
        cash: { tickets: 1, fare: '500.00' },
        starpay: { tickets: 2, fare: '1000.00' },
      },
      cancelledTickets: 0,
      pendingBookings: 0,
    });
    expect(
      await sales.dashboard(asSeller, { from: '2020-01-01', to: '2020-01-31' }),
    ).toMatchObject({ ticketsSold: 0, fareTotal: '0.00' });
    expect(await sales.dashboard(asSeller2, {})).toMatchObject({
      ticketsSold: 0,
      fareTotal: '0.00',
    });
    expect(
      await failure(() =>
        sales.dashboard(asSeller, { from: '2026-12-02', to: '2026-12-01' }),
      ),
    ).toEqual({ status: 400, message: 'from must not be after to.' });
    expect(
      await failure(() => sales.dashboard(asSeller, { from: '2026-02-30' })),
    ).toEqual({ status: 400, message: 'from and to must be real dates.' });
    expect(
      await failure(() => sales.listTrips(asSeller, { date: '2026-02-30' })),
    ).toEqual({ status: 400, message: 'date must be a real date.' });
  });

  it("cancellation: any paid booking of the company, with the code sent to the booking's contact phone", async () => {
    redis.store.clear();
    const [starpaySale] = (
      await sales.listMyBookings(asSeller, {})
    ).data.filter((b) => b.payment === 'starpay');
    const ref = starpaySale.bookingReference;

    // another company's sales person: the same 404 as an unknown reference
    for (const [actor, reference] of [
      [asSeller2, ref],
      [asSeller, 'BT-ZZZZZZZZ'],
    ] as const) {
      expect(
        await failure(() => sales.requestCancellationCode(actor, reference)),
      ).toEqual({ status: 404, message: 'Booking not found.' });
    }

    mockedSendSMS.mockClear();
    expect(
      await sales.requestCancellationCode(asSeller, ref.toLowerCase()),
    ).toEqual({
      message: "A code has been sent to the booking's contact phone.",
    });
    const [[to, message]] = mockedSendSMS.mock.calls.map(([a, b]) => [
      String(a),
      String(b),
    ]);
    const code = /code: (\d{6})\./.exec(message)![1];
    expect([to, message]).toEqual([
      '0978000401',
      `Selam Bus staff asked to cancel your booking ${ref}. If you agree, give them this code: ${code}. It expires in 5 minutes.`,
    ]);
    // Staff-initiated: the code request is audit-logged, without the phone or code.
    const requested = await prisma.auditLog.findMany({
      where: {
        action: 'booking.cancel_code_requested',
        entityId: starpaySale.id,
      },
      select: {
        actorId: true,
        actorRole: true,
        companyId: true,
        entityType: true,
        details: true,
      },
    });
    expect(requested).toEqual([
      {
        actorId: seller,
        actorRole: 'SALES',
        companyId: ids.company1,
        entityType: 'booking',
        details: { channel: 'sales' },
      },
    ]);
    expect(JSON.stringify(requested)).not.toContain(code);
    // the preview of the chosen seat only
    const seatQuote = await sales.quoteCancellation(asSeller, ref, ['2']);
    expect(seatQuote).toMatchObject({ cancellable: true, seats: ['2'] });
    expect(
      (await sales.quoteCancellation(asSeller, ref, ['99'])).cancellable,
    ).toBe(false);
    expect(
      await failure(() => sales.requestCancellationCode(asSeller, ref)),
    ).toMatchObject({ status: 429 });
    // a refused request (cooldown) is not logged again
    expect(
      await prisma.auditLog.count({
        where: {
          action: 'booking.cancel_code_requested',
          entityId: starpaySale.id,
        },
      }),
    ).toBe(1);
    expect(
      await failure(() =>
        sales.confirmCancellation(asSeller2, ref, code, ['2']),
      ),
    ).toEqual({ status: 404, message: 'Booking not found.' });
    expect(
      await failure(() =>
        sales.confirmCancellation(
          asSeller,
          ref,
          code === '000000' ? '111111' : '000000',
          ['2'],
        ),
      ),
    ).toEqual({ status: 401, message: 'The code is invalid or has expired.' });

    const done = await sales.confirmCancellation(asSeller, ref, code, ['2']);
    expect(done).toMatchObject({
      bookingReference: ref,
      bookingStatus: 'confirmed',
      cancelledSeats: ['2'],
      refund: { status: expect.any(String) as unknown as string },
    });
    const pct = new Prisma.Decimal(done.refund!.refundPercentage);
    expect(done.refund!.refundAmount).toBe(
      new Prisma.Decimal(500).times(pct).dividedBy(100).toFixed(2),
    );
    const refund = await prisma.refund.findFirstOrThrow({
      where: { refundReference: done.refund!.refundReference },
    });
    expect(refund).toMatchObject({
      reasonDescription:
        "Cancelled by company sales staff with the booker's code",
      metadata: { channel: 'sales', cancelledById: seller, seats: ['2'] },
    });
    // the code is single use
    expect(
      await failure(() => sales.confirmCancellation(asSeller, ref, code)),
    ).toEqual({ status: 401, message: 'The code is invalid or has expired.' });
  });

  it('cancellation: a booking made online is cancelled too; a cancelled one is 409', async () => {
    redis.store.clear();
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: 'ORD-F31-ONLINE' } } }),
    );
    const online = await s.createBooking({
      tripId: trips.mine,
      contactPersonName: 'Online Guest',
      contactPersonPhone: '0978000499',
      passengers: [{ fullName: 'Online Guest', seatNumber: '4', idNumber: '' }],
    });
    await s.starpayCallback({ billRefNo: 'ORD-F31-ONLINE', status: 'PAID' });
    const ref = online.booking.bookingReference;

    mockedSendSMS.mockClear();
    await sales.requestCancellationCode(asSeller, ref);
    const [[to, message]] = mockedSendSMS.mock.calls.map(([a, b]) => [
      String(a),
      String(b),
    ]);
    expect(to).toBe('0978000499');
    const code = /code: (\d{6})\./.exec(message)![1];
    expect(
      await sales.confirmCancellation(
        asSeller,
        ref,
        code,
        undefined,
        'duplicate_ticket',
      ),
    ).toMatchObject({
      bookingStatus: 'cancelled',
      cancelledSeats: ['4'],
    });
    expect(
      await prisma.booking.findUniqueOrThrow({
        where: { id: online.booking.id },
        select: { status: true, cancellationReason: true, createdById: true },
      }),
    ).toEqual({
      status: 'cancelled',
      cancellationReason:
        "Cancelled by company sales staff with the booker's code: Duplicate ticket issued",
      createdById: null,
    });
    // The seller's reason, as a code, with the seller as the actor.
    expect(
      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: online.booking.id, action: 'booking.cancelled' },
        select: { actorId: true, actorRole: true, details: true },
      }),
    ).toMatchObject({
      actorId: seller,
      actorRole: 'SALES',
      details: { channel: 'sales', reason: 'duplicate_ticket' },
    });
    expect(
      await failure(() => sales.requestCancellationCode(asSeller, ref)),
    ).toEqual({
      status: 409,
      message:
        'Only a paid booking that is not cancelled can be cancelled here.',
    });
    redis.store.clear();
  });

  it('dashboard after cancellations: a cancelled ticket leaves the totals', async () => {
    expect(await sales.dashboard(asSeller, {})).toMatchObject({
      ticketsSold: 2,
      fareTotal: '1000.00',
      byPayment: {
        cash: { tickets: 1, fare: '500.00' },
        starpay: { tickets: 1, fare: '500.00' },
      },
      cancelledTickets: 1,
    });
  });
});

describe('Sales shift summary and handover; sales cancellation preview (decisions 2026-12-29)', () => {
  const hour = 3_600_000;
  const trip = randomUUID();
  const sellerA = randomUUID();
  const sellerB = randomUUID();
  const sellerC = randomUUID();
  const actor = (userId: string, companyId: string) => ({
    userId,
    role: 'SALES',
    realm: 'TRANSPORT_COMPANY',
    companyId,
  });
  const asA = actor(sellerA, ids.company1);
  const asB = actor(sellerB, ids.company1);
  const asC = actor(sellerC, ids.company2);
  let cancellations: BookingCancellationService;
  let sales: SalesService;
  let shifts: SalesShiftService;
  const totals = { cash: '', online: '' };
  let cashRef = '';
  let refund = { refundReference: '', refundAmount: '' };

  const sale = (
    payment: 'starpay' | 'cash',
    seats: string[],
  ): SalesBookingDto => ({
    tripId: trip,
    payment,
    contactPersonName: 'Shift Customer',
    contactPersonPhone: '0978000561',
    passengers: seats.map((seatNumber) => ({
      fullName: `Shift Rider ${seatNumber}`,
      seatNumber,
      idNumber: '',
    })),
  });
  const money = (v: Prisma.Decimal | string) =>
    new Prisma.Decimal(v).toFixed(2);

  beforeAll(async () => {
    cancellations = new BookingCancellationService(
      prisma,
      new SeatInventoryService(),
      s,
      redis as unknown as Redis,
    );
    sales = new SalesService(
      prisma,
      s,
      cancellations,
      new BookingLookupLimiter(redis as unknown as Redis),
    );
    shifts = new SalesShiftService(prisma);
    const dep = new Date(Date.now() + 24 * hour);
    const arr = new Date(Date.now() + 30 * hour);
    const fleet = await fleetOf(ids.company1);
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${trip}::uuid, ${ids.company1}::uuid, ${fleet.route}::uuid, ${fleet.bus}::uuid,
              ${fleet.driver}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 6, 6, 0,
              'scheduled'::trips_status_enum, ${dep}::timestamp, ${arr}::timestamp,
              ${day(5)}::timestamp, ${day(5)}::timestamp)`;
    for (const seatNumber of ['1', '2', '3', '4', '5', '6']) {
      await prisma.$executeRaw`
        INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
        VALUES (${trip}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
    }
    await prisma.user.createMany({
      data: [
        [sellerA, '0978000571', ids.company1],
        [sellerB, '0978000572', ids.company1],
        [sellerC, '0978000573', ids.company2],
      ].map(([id, phone, companyId]) => ({
        id,
        firstName: 'Shift',
        lastName: 'Seller',
        phone,
        role: 'SALES' as const,
        realm: 'TRANSPORT_COMPANY' as const,
        companyId,
      })),
    });
  });

  it('starts the day empty, with no handover; a seller without a company is refused', async () => {
    expect(await shifts.summary(asA)).toEqual({
      date: ethiopianDayOf(new Date()),
      tickets: 0,
      bookings: 0,
      cancellations: { seats: 0, refundTotal: '0.00' },
      grossSales: '0.00',
      netRevenue: '0.00',
      cash: { bookings: 0, amount: '0.00' },
      online: [],
      cashRefunds: { count: 0, amount: '0.00' },
      netCash: '0.00',
      handover: null,
    });
    expect(
      await errorOf(() => shifts.summary({ ...asA, companyId: null })),
    ).toMatchObject({ status: 403 });
  });

  it("counts the seller's own cash and online sales of today, not a colleague's", async () => {
    const cash = await sales.createBooking(asA, sale('cash', ['1', '2']));
    cashRef = cash.booking.bookingReference;
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: 'ORD-SHIFT-1' } } }),
    );
    const online = await sales.createBooking(asA, sale('starpay', ['3']));
    await s.starpayCallback({ billRefNo: 'ORD-SHIFT-1', status: 'PAID' });
    await sales.createBooking(asB, sale('cash', ['4']));
    // a sale still waiting for payment is not counted
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: 'ORD-SHIFT-2' } } }),
    );
    await sales.createBooking(asA, sale('starpay', ['5']));

    totals.cash = money(cash.booking.totalAmount);
    totals.online = money(online.booking.totalAmount);
    const gross = money(new Prisma.Decimal(totals.cash).plus(totals.online));
    expect(await shifts.summary(asA)).toMatchObject({
      tickets: 3,
      bookings: 2,
      grossSales: gross,
      netRevenue: gross,
      cash: { bookings: 1, amount: totals.cash },
      online: [{ gateway: 'starpay', bookings: 1, amount: totals.online }],
      cashRefunds: { count: 0, amount: '0.00' },
      netCash: totals.cash,
    });
    expect(await shifts.summary(asB)).toMatchObject({
      tickets: 1,
      bookings: 1,
      online: [],
    });
    expect(await shifts.summary(asC)).toMatchObject({ tickets: 0 });
  });

  it('previews a cancellation: own company only, seats with names, phone ending, refund now', async () => {
    const preview = await sales.quoteCancellation(asB, cashRef.toLowerCase());
    expect(preview).toMatchObject({
      bookingReference: cashRef,
      cancellable: true,
      reason: null,
      paid: true,
      status: 'confirmed',
      customerName: 'Shift Customer',
      contactPhoneEnding: '561',
      seats: ['1', '2'],
      trip: { origin: expect.any(String) as unknown as string },
      passengers: [
        {
          seat: '1',
          passengerName: 'Shift Rider 1',
          fare: '500.00',
          cancelled: false,
          boarded: false,
        },
        {
          seat: '2',
          passengerName: 'Shift Rider 2',
          fare: '500.00',
          cancelled: false,
          boarded: false,
        },
      ],
    });
    expect(Number(preview.refundAmount)).toBeGreaterThan(0);
    expect(
      await errorOf(() => sales.quoteCancellation(asC, cashRef)),
    ).toMatchObject({ status: 404 });
    expect(
      await errorOf(() => sales.quoteCancellation(asA, 'BT-NOPE2345')),
    ).toMatchObject({ status: 404 });

    // an unpaid booking: shown, but not cancellable here
    const pending = await prisma.booking.findFirstOrThrow({
      where: { tripId: trip, status: 'pending' },
      select: { bookingReference: true },
    });
    expect(
      await sales.quoteCancellation(asA, pending.bookingReference),
    ).toMatchObject({
      cancellable: false,
      paid: false,
      reason:
        'This booking is not paid yet. An unpaid booking is released when its payment time ends.',
    });
  });

  it('counts the seats the seller cancelled today and the cash refunds they paid out', async () => {
    redis.store.clear();
    mockedSendSMS.mockClear();
    await sales.requestCancellationCode(asA, cashRef);
    const code = /code: (\d{6})\./.exec(
      String(mockedSendSMS.mock.calls[0][1]),
    )![1];
    const result = await sales.confirmCancellation(asA, cashRef, code, ['2']);
    refund = {
      refundReference: result.refund!.refundReference,
      refundAmount: result.refund!.refundAmount,
    };
    const gross = new Prisma.Decimal(totals.cash).plus(totals.online);
    expect(await shifts.summary(asA)).toMatchObject({
      // issued today: the cancelled ticket was still issued
      tickets: 3,
      cancellations: { seats: 1, refundTotal: refund.refundAmount },
      grossSales: money(gross),
      netRevenue: money(gross.minus(refund.refundAmount)),
      cashRefunds: { count: 0, amount: '0.00' },
    });
    // a colleague's cancellations are not theirs
    expect(await shifts.summary(asB)).toMatchObject({
      cancellations: { seats: 0, refundTotal: '0.00' },
    });

    // seller B pays the refund out: it is B's cash refund
    redis.store.clear();
    mockedSendSMS.mockClear();
    await cancellations.requestCollectionCode(
      asB,
      refund.refundReference,
      '0978000561',
    );
    const payCode = /is (\d{6})\./.exec(
      String(mockedSendSMS.mock.calls[0][1]),
    )![1];
    await cancellations.markRefundPaid(
      asB,
      refund.refundReference,
      '0978000561',
      payCode,
    );
    expect(await shifts.summary(asB)).toMatchObject({
      cashRefunds: { count: 1, amount: refund.refundAmount },
      netCash: money(
        new Prisma.Decimal((await shifts.summary(asB)).cash.amount).minus(
          refund.refundAmount,
        ),
      ),
    });
    expect(await shifts.summary(asA)).toMatchObject({
      cashRefunds: { count: 0, amount: '0.00' },
      netCash: totals.cash,
    });
  });

  it('closes the day once: expected cash, variance and note saved and audited', async () => {
    const expected = new Prisma.Decimal('2000.00').plus(totals.cash);
    const counted = expected.minus('10.50');
    const handover = await shifts.close(asA, {
      openingFloat: '2000',
      countedCash: counted.toFixed(2),
      note: '  Handed to the afternoon desk  ',
    });
    expect(handover).toEqual({
      reference: expect.stringMatching(
        /^SHF-[A-HJKMNP-Z2-9]{8}$/,
      ) as unknown as string,
      date: ethiopianDayOf(new Date()),
      openingFloat: '2000.00',
      cashSales: totals.cash,
      cashRefunds: '0.00',
      expectedCash: money(expected),
      countedCash: money(counted),
      variance: '-10.50',
      note: 'Handed to the afternoon desk',
      closedAt: expect.any(Date) as unknown as Date,
    });
    expect((await shifts.summary(asA)).handover).toEqual(handover);
    expect((await shifts.summary(asB)).handover).toBeNull();

    expect(
      await errorOf(() =>
        shifts.close(asA, { openingFloat: '0', countedCash: '0' }),
      ),
    ).toMatchObject({ status: 409, message: SHIFT_ALREADY_CLOSED });
    expect(
      await prisma.salesShiftHandover.count({ where: { sellerId: sellerA } }),
    ).toBe(1);

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'sales_shift.closed', actorId: sellerA },
    });
    expect(audit).toMatchObject({
      actorRole: 'SALES',
      entityType: 'sales_shift',
      companyId: ids.company1,
      details: {
        date: ethiopianDayOf(new Date()),
        openingFloat: '2000.00',
        cashSales: totals.cash,
        cashRefunds: '0.00',
        expectedCash: money(expected),
        countedCash: money(counted),
        variance: '-10.50',
        withNote: true,
      },
    });

    // B, with a refund paid out, no note: a cash shortage of the refund
    const b = await shifts.close(asB, {
      openingFloat: '0.00',
      countedCash: '0',
    });
    expect(b.note).toBeNull();
    expect(b.cashRefunds).toBe(refund.refundAmount);
    expect(b.variance).toBe(
      money(
        new Prisma.Decimal(0).minus(
          new Prisma.Decimal(b.cashSales).minus(refund.refundAmount),
        ),
      ),
    );
  });

  it('validates the close form: amounts in ETB with at most two decimals, a short note', async () => {
    const check = async (body: Record<string, unknown>) =>
      (await validate(plainToInstance(SalesShiftCloseDto, body))).map(
        (e) => e.property,
      );
    expect(await check({ openingFloat: '2000.50', countedCash: '0' })).toEqual(
      [],
    );
    expect(
      await check({ openingFloat: '-1', countedCash: '1.234', note: 'x' }),
    ).toEqual(['openingFloat', 'countedCash']);
    expect(
      await check({
        openingFloat: '100000000',
        countedCash: '01',
        note: 'n'.repeat(201),
      }),
    ).toEqual(['openingFloat', 'countedCash', 'note']);
    expect(await check({})).toEqual(['openingFloat', 'countedCash']);
  });
});

describe('F34: only open trips of ACTIVE companies, before departure, are found and booked', () => {
  const hour = 3_600_000;
  const company3 = randomUUID();
  const trips = {
    open: randomUUID(),
    departed: randomUUID(),
    cancelled: randomUUID(),
    pendingCompany: randomUUID(),
  };
  let tripDay = '';
  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  const book = (tripId: string) =>
    s.createBooking({
      tripId,
      contactPersonName: 'Late Guest',
      contactPersonPhone: '0978000501',
      passengers: [{ fullName: 'Late Guest', seatNumber: '1', idNumber: '' }],
    });

  beforeAll(async () => {
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                       status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${company3}::uuid, 'LIC-3', 'Pending Bus', '0911111113', 'Addis Ababa', 'Addis Ababa',
              'PENDING', 7.5, ${day(1)}, ${day(1)})`;
    // times relative to now, so the trips mean the same whenever this runs
    const now = Date.now();
    for (const [id, companyId, offset, status] of [
      [trips.open, ids.company1, 3, 'scheduled'],
      [trips.departed, ids.company1, -1, 'scheduled'],
      [trips.cancelled, ids.company1, 3, 'cancelled'],
      [trips.pendingCompany, company3, 3, 'scheduled'],
    ] as const) {
      const dep = new Date(now + offset * hour);
      if (id === trips.open) tripDay = ethiopianDayOf(dep);
      const arr = new Date(now + (offset + 6) * hour);
      const fleet = await fleetOf(companyId);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${companyId}::uuid, ${fleet.route}::uuid, ${fleet.bus}::uuid,
                ${fleet.driver}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 2, 2, 0,
                ${status}::trips_status_enum, ${dep}::timestamp, ${arr}::timestamp,
                ${day(5)}::timestamp, ${day(5)}::timestamp)`;
      for (const seatNumber of ['1', '2']) {
        await prisma.$executeRaw`
          INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
      }
    }
  });

  it('tripBookingProblem: cancelled or completed, departed, or a company that is not ACTIVE', () => {
    const now = new Date('2026-06-01T10:00:00Z');
    const trip = (status: string, dep: string, companyStatus = 'ACTIVE') =>
      tripBookingProblem(
        { status, departureTime: new Date(dep), companyStatus },
        now,
      );
    expect(trip('scheduled', '2026-06-01T10:00:01Z')).toBeNull();
    expect(trip('delayed', '2026-06-01T12:00:00Z')).toBeNull();
    expect(trip('scheduled', '2026-06-01T10:00:00Z')).toBe(
      'This trip has already departed.',
    );
    expect(trip('cancelled', '2026-06-02T10:00:00Z')).toBe(
      'This trip is no longer available for booking',
    );
    expect(trip('completed', '2026-05-01T10:00:00Z')).toBe(
      'This trip is no longer available for booking',
    );
    for (const companyStatus of [
      'PENDING',
      'SUSPENDED',
      'INACTIVE',
      'REJECTED',
    ]) {
      expect(trip('scheduled', '2026-06-02T10:00:00Z', companyStatus)).toBe(
        'This company is not taking bookings right now.',
      );
    }
  });

  it('search shows only the open trip of an ACTIVE company that has not departed', async () => {
    const found = (
      (
        await s.searchTrips({
          departureCityId: ids.cityAddis,
          arrivalCityId: ids.cityAdama,
          departureDate: tripDay,
        } as never)
      ).data as Row[]
    ).map((t) => t.id);
    expect(found).toContain(trips.open);
    expect(found).not.toContain(trips.departed);
    expect(found).not.toContain(trips.cancelled);
    expect(found).not.toContain(trips.pendingCompany);
  });

  it('the trip page still loads, marked with the reason; booking is refused with it', async () => {
    for (const [id, bookable, reason, status] of [
      [trips.open, true, null, 201],
      [trips.departed, false, 'This trip has already departed.', 409],
      [
        trips.cancelled,
        false,
        'This trip is no longer available for booking',
        409,
      ],
      [
        trips.pendingCompany,
        false,
        'This company is not taking bookings right now.',
        409,
      ],
    ] as const) {
      expect(await s.getTripDetail(id)).toMatchObject({
        id,
        bookable,
        notBookableReason: reason,
      });
      if (status === 409) {
        mockedPost.mockClear();
        expect(await failure(() => book(id))).toEqual({
          status: 409,
          message: reason,
        });
        expect(mockedPost).not.toHaveBeenCalled();
        expect(await prisma.booking.count({ where: { tripId: id } })).toBe(0);
      } else {
        mockedPost.mockImplementationOnce(() =>
          Promise.resolve({ data: { data: { order_id: 'ORD-F34-1' } } }),
        );
        expect((await book(id)).booking.status).toBe('pending');
      }
    }
  });

  it('sales staff: no trips of a company that is not ACTIVE', async () => {
    const seller = {
      userId: ids.userDriver,
      role: 'SALES',
      realm: 'TRANSPORT_COMPANY',
      companyId: company3,
    };
    const sales = new SalesService(
      prisma,
      s,
      new BookingCancellationService(
        prisma,
        new SeatInventoryService(),
        s,
        redis as unknown as Redis,
      ),
      new BookingLookupLimiter(redis as unknown as Redis),
    );
    expect((await sales.listTrips(seller, {})).data).toEqual([]);
    expect(
      await failure(() =>
        sales.createBooking(seller, {
          tripId: trips.pendingCompany,
          payment: 'cash',
          contactPersonName: 'Late Guest',
          contactPersonPhone: '0978000501',
          passengers: [
            { fullName: 'Late Guest', seatNumber: '2', idNumber: '' },
          ],
        }),
      ),
    ).toEqual({
      status: 409,
      message: 'This company is not taking bookings right now.',
    });
  });
});

describe('F40: trips are edited, cancelled by their company, or deleted if never booked', () => {
  const hour = 3_600_000;
  const trips = {
    edit: randomUUID(), // no bookings: everything may change
    booked: randomUUID(), // bookings: crew, bus and times only
    cancel: randomUUID(), // cancelled by the company
    boarded: randomUUID(), // a passenger has boarded
    gone: randomUUID(), // departed an hour ago
    never: randomUUID(), // never booked: may be deleted
    race: randomUUID(), // a booking racing a cancellation
  };
  const booker = randomUUID();
  const admin1 = randomUUID();
  const admin2 = randomUUID();
  const driverUser2 = randomUUID();
  const driverUserC2 = randomUUID();
  const driver2 = randomUUID(); // company1
  const driverC2 = randomUUID(); // company2
  const route2 = randomUUID(); // company1, Adama -> Addis
  const busA = randomUUID(); // company1, seats 1, 2, 5
  const busB = randomUUID(); // company1, seats 1, 3
  const busC2 = randomUUID(); // company2
  const asBooker = { userId: booker, realm: 'PASSANGER' };
  const staff = (userId: string, companyId: string) => ({
    userId,
    role: 'COMPANY_ADMIN',
    realm: 'TRANSPORT_COMPANY',
    companyId,
  });
  const superAdmin = {
    userId: ids.admin,
    role: 'SUPER_ADMIN',
    realm: 'SYSTEM',
  };
  let c: BookingCancellationService;
  let t: TripChangesService;
  let orderCount = 0;
  const departures: Record<string, Date> = {};

  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  /** A date-time with an explicit offset, as the API accepts it. */
  const apiTime = (date: Date) => `${date.toISOString().slice(0, 16)}Z`;
  const paidBooking = async (
    tripId: string,
    passengers: { fullName: string; phone?: string; seatNumber: string }[],
  ) => {
    const order = `ORD-F40-${++orderCount}`;
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: order } } }),
    );
    await s.createBooking({ tripId, passengers } as CreateBookingDTO, asBooker);
    await s.starpayCallback({ billRefNo: order, status: 'PAID' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    mockedSendSMS.mockClear();
    return prisma.booking.findFirstOrThrow({
      where: { orderNumber: order },
      include: { passengers: { orderBy: { seatNumber: 'asc' } } },
    });
  };
  const seatsOf = async (tripId: string) =>
    (
      await prisma.tripSeat.findMany({
        where: { tripId },
        select: { seatNumber: true, status: true },
      })
    )
      .sort((a, b) => a.seatNumber.localeCompare(b.seatNumber))
      .map((seat) => `${seat.seatNumber}:${seat.status}`);
  const counters = (tripId: string) =>
    prisma.trip.findUniqueOrThrow({
      where: { id: tripId },
      select: { totalSeats: true, availableSeats: true, bookedSeats: true },
    });
  const smsTo = () =>
    mockedSendSMS.mock.calls.map(([to, message]) => [
      String(to),
      String(message),
    ]);
  const sumOf = (
    passengers: { totalAmount: Prisma.Decimal }[],
    pick: (p: {
      totalAmount: Prisma.Decimal;
      platformFee: Prisma.Decimal;
    }) => Prisma.Decimal = (p) => p.totalAmount,
  ) =>
    passengers
      .reduce((sum, p) => sum.plus(pick(p as never)), new Prisma.Decimal(0))
      .toFixed(2);

  beforeAll(async () => {
    c = new BookingCancellationService(
      prisma,
      new SeatInventoryService(),
      s,
      redis as unknown as Redis,
    );
    t = new TripChangesService(prisma, new SeatInventoryService());
    await prisma.user.createMany({
      data: [
        [booker, '0978000601', 'PASSANGER', 'PASSANGER', null],
        [
          admin1,
          '0978000611',
          'COMPANY_ADMIN',
          'TRANSPORT_COMPANY',
          ids.company1,
        ],
        [
          admin2,
          '0978000612',
          'COMPANY_ADMIN',
          'TRANSPORT_COMPANY',
          ids.company2,
        ],
        [
          driverUser2,
          '0978000613',
          'DRIVER',
          'TRANSPORT_COMPANY',
          ids.company1,
        ],
        [
          driverUserC2,
          '0978000614',
          'DRIVER',
          'TRANSPORT_COMPANY',
          ids.company2,
        ],
      ].map(([id, phone, role, realm, companyId]) => ({
        id: id!,
        firstName: 'F40',
        lastName: 'User',
        phone: phone!,
        role: role as never,
        realm: realm as never,
        companyId,
      })),
    });
    for (const [id, userId, companyId, licence] of [
      [driver2, driverUser2, ids.company1, 'L-F40-1'],
      [driverC2, driverUserC2, ids.company2, 'L-F40-2'],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass", status,
                             "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn",
                             "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${companyId}::uuid, ${userId}::uuid, ${licence}, 'C', 'ACTIVE',
                ${ids.admin}::uuid, ${day(20)}, ${day(21)}, ${day(3)}, ${day(3)})`;
    }
    const seatRow = (...numbers: string[]) =>
      JSON.stringify([
        numbers.map((seatNumber) => ({ type: 'seat', seatNumber })),
      ]);
    for (const [id, companyId, plate, seats] of [
      [busA, ids.company1, 'AA-F40-A', seatRow('1', '2', '5')],
      [busB, ids.company1, 'AA-F40-B', seatRow('1', '3')],
      [busC2, ids.company2, 'AA-F40-C', seatRow('1', '2', '3', '4')],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                           "seatLayout", "createdById", "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${companyId}::uuid, ${ids.model1}::uuid, ${plate}, ${plate},
                'active', ${seats}::json, ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
    }
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                          "destinationTerminalId", description, distance, price, stops, "isActive",
                          "estimatedDurationMinutes", "createdById", "createdAt", "updatedAt") VALUES
        (${route2}::uuid, ${ids.company1}::uuid, ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid,
         ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid, 'Back', 100, 350.5, '[]'::json, true,
         360, ${ids.admin}::uuid, ${day(5)}, ${day(5)})`;
    const now = Date.now();
    for (const [id, offset] of [
      [trips.edit, 48],
      [trips.booked, 48],
      [trips.cancel, 48],
      [trips.boarded, 48],
      [trips.gone, -1],
      [trips.never, 48],
      [trips.race, 48],
    ] as const) {
      const dep = new Date(Math.floor((now + offset * hour) / 60_000) * 60_000);
      departures[id] = dep;
      const arr = new Date(dep.getTime() + 6 * hour);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
                ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 4, 4, 0,
                'scheduled', ${dep}, ${arr}, ${day(5)}, ${day(5)})`;
      for (const seatNumber of ['1', '2', '3', '4']) {
        await prisma.$executeRaw`
          INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
      }
    }
    mockedSendSMS.mockClear();
  });

  it('edit without bookings: route, cities, terminals, times, fare, bus and driver', async () => {
    const edited = await t.update(staff(admin1, ids.company1), trips.edit, {
      routeId: route2,
      originCityId: ids.cityAdama,
      destinationCityId: ids.cityAddis,
      originTerminalId: ids.terminalAdama,
      destinationTerminalId: ids.terminalAddis,
      departureDateTime: '2099-01-10T08:00',
      arrivalDateTime: '2099-01-10T14:00',
      fare: 600.5,
      busId: busA,
      driverId: driver2,
    });
    expect(edited).toMatchObject({
      routeId: route2,
      originCityId: ids.cityAdama,
      destinationCityId: ids.cityAddis,
      baseFare: '600.50',
      currentFare: '600.50',
      busId: busA,
      driverId: driver2,
      totalSeats: 3,
      availableSeats: 3,
      bookedSeats: 0,
    });
    // F36: Ethiopian time
    expect(edited.departureTime.toISOString()).toBe('2099-01-10T05:00:00.000Z');
    expect(await seatsOf(trips.edit)).toEqual([
      '1:AVAILABLE',
      '2:AVAILABLE',
      '5:AVAILABLE',
    ]);
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('edit: refused for nothing, another company, foreign bus or driver, bad times', async () => {
    const admin = staff(admin1, ids.company1);
    expect(await failure(() => t.update(admin, trips.edit, {}))).toEqual({
      status: 400,
      message: 'Nothing to change.',
    });
    expect(
      await failure(() =>
        t.update(staff(admin2, ids.company2), trips.edit, { fare: 1 }),
      ),
    ).toEqual({ status: 404, message: 'Trip not found.' });
    expect(
      await failure(() => t.update(admin, trips.edit, { busId: busC2 })),
    ).toEqual({ status: 404, message: `Bus with id = ${busC2} not found` });
    expect(
      await failure(() => t.update(admin, trips.edit, { driverId: driverC2 })),
    ).toEqual({
      status: 404,
      message: `Driver with id = ${driverC2} not found`,
    });
    expect(
      await failure(() =>
        t.update(admin, trips.edit, { arrivalDateTime: '2099-01-10T08:20' }),
      ),
    ).toEqual({
      status: 400,
      message: 'Arrival must be at least 30 minutes after departure',
    });
    expect(
      await failure(() =>
        t.update(admin, trips.edit, {
          departureDateTime: '2020-01-10T08:00',
          arrivalDateTime: '2020-01-10T14:00',
        }),
      ),
    ).toEqual({ status: 400, message: 'The departure must be in the future.' });
    expect(
      await failure(() => t.update(admin, trips.gone, { fare: 1 })),
    ).toEqual({
      status: 409,
      message: 'The trip has already departed; it can no longer be edited.',
    });
    // the super admin edits any company's trip
    expect(
      await t.update(superAdmin, trips.edit, { estimatedDuration: 300 }),
    ).toMatchObject({ estimatedDuration: 300 });
  });

  it('with bookings: places are fixed, a new fare is for new bookings, the bus must keep every booked seat', async () => {
    const admin = staff(admin1, ids.company1);
    const kept = await paidBooking(trips.booked, [
      { fullName: 'F40 One', seatNumber: '1' },
      { fullName: 'F40 Two', phone: '0978000621', seatNumber: '2' },
    ]);
    // seat 4: sold, then cancelled (booking history refers to the seat row)
    const gone = await paidBooking(trips.booked, [
      { fullName: 'F40 Four', seatNumber: '4' },
    ]);
    await c.cancelOwnBooking(booker, gone.bookingReference);
    mockedSendSMS.mockClear();

    expect(
      await failure(() => t.update(admin, trips.booked, { routeId: route2 })),
    ).toEqual({
      status: 409,
      message:
        'This trip has bookings: its route, cities and terminals can no longer change. Cancel the trip instead.',
    });
    // the same value is not a change
    expect(
      await t.update(admin, trips.booked, {
        routeId: ids.route1,
        fare: 700,
        driverId: driver2,
      }),
    ).toMatchObject({ baseFare: '700.00', driverId: driver2 });
    expect(
      (
        await prisma.booking.findUniqueOrThrow({
          where: { id: kept.id },
          select: { totalAmount: true },
        })
      ).totalAmount.toFixed(2),
    ).toBe(kept.totalAmount.toFixed(2));

    expect(
      await failure(() => t.update(admin, trips.booked, { busId: busB })),
    ).toEqual({
      status: 409,
      message:
        'The new bus has no seat 2, which is booked or held on this trip.',
    });
    expect(await seatsOf(trips.booked)).toEqual([
      '1:BOOKED',
      '2:BOOKED',
      '3:AVAILABLE',
      '4:AVAILABLE',
    ]);

    // Decisions 2026-12-26: a bus that is not active is not swapped onto a trip.
    await prisma.bus.update({
      where: { id: busA },
      data: { status: 'maintenance' },
    });
    expect(
      await failure(() => t.update(admin, trips.booked, { busId: busA })),
    ).toEqual({
      status: 400,
      message:
        'Bus AA-F40-A is maintenance: only an active bus can be put on a trip.',
    });
    await prisma.bus.update({
      where: { id: busA },
      data: { status: 'active' },
    });

    // seats 1, 2, 5: seat 3 goes, seat 4 is kept BLOCKED for its history
    await t.update(admin, trips.booked, { busId: busA });
    expect(await seatsOf(trips.booked)).toEqual([
      '1:BOOKED',
      '2:BOOKED',
      '4:BLOCKED',
      '5:AVAILABLE',
    ]);
    expect(await counters(trips.booked)).toEqual({
      totalSeats: 3,
      availableSeats: 1,
      bookedSeats: 2,
    });
    // and back: seat 4 reopens, seat 3 returns, seat 5 goes
    await t.update(admin, trips.booked, { busId: ids.bus1 });
    expect(await seatsOf(trips.booked)).toEqual([
      '1:BOOKED',
      '2:BOOKED',
      '3:AVAILABLE',
      '4:AVAILABLE',
    ]);
    expect(await counters(trips.booked)).toEqual({
      totalSeats: 4,
      availableSeats: 2,
      bookedSeats: 2,
    });
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('a departure moved by an hour or more: SMS, and the booker may cancel with the full amount paid', async () => {
    const admin = staff(admin1, ids.company1);
    const before = departures[trips.booked];
    const later = new Date(before.getTime() + 2 * hour);
    await t.update(admin, trips.booked, {
      departureDateTime: apiTime(later),
      arrivalDateTime: apiTime(new Date(later.getTime() + 6 * hour)),
    });
    const booking = await prisma.booking.findFirstOrThrow({
      where: { tripId: trips.booked, status: 'confirmed' },
      include: { passengers: { orderBy: { seatNumber: 'asc' } } },
    });
    expect(booking.scheduleChangedAt).not.toBeNull();
    const sms = smsTo();
    expect(sms.map(([to]) => to)).toEqual(['0978000601', '0978000621']);
    expect(sms[0][1]).toContain(
      `Selam Bus: your trip Addis Ababa -> Adama (booking ${booking.bookingReference}) now departs `,
    );
    expect(sms[0][1]).toContain('You may cancel it with a full refund.');
    expect(sms[1][1]).toContain('Dear F40 Two. Your trip Addis Ababa -> Adama');

    const result = await c.cancelOwnBooking(booker, booking.bookingReference);
    expect(result.refund).toMatchObject({
      refundPercentage: '100',
      originalAmount: sumOf(booking.passengers),
      refundAmount: sumOf(booking.passengers),
    });
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { refundReference: result.refund!.refundReference },
    });
    expect(refund.platformFeeRefunded.toFixed(2)).toBe(
      sumOf(booking.passengers, (p) => p.platformFee),
    );
    expect(refund.metadata).toMatchObject({
      rule: 'schedule_change',
      refundPercentage: '100',
    });
  });

  it('a move under an hour: SMS without the offer; the policy applies (bookings after a move are not affected)', async () => {
    const admin = staff(admin1, ids.company1);
    // made after the 2-hour move: not entitled to a free cancellation
    const booking = await paidBooking(trips.booked, [
      { fullName: 'F40 Three', seatNumber: '3' },
    ]);
    expect(booking.scheduleChangedAt).toBeNull();
    const trip = await prisma.trip.findUniqueOrThrow({
      where: { id: trips.booked },
    });
    await t.update(admin, trips.booked, {
      departureDateTime: apiTime(
        new Date(trip.departureTime.getTime() + 30 * 60_000),
      ),
    });
    const [[to, message]] = smsTo();
    expect(to).toBe('0978000601');
    expect(message).not.toContain('full refund');
    expect(
      (
        await prisma.booking.findUniqueOrThrow({
          where: { id: booking.id },
          select: { scheduleChangedAt: true },
        })
      ).scheduleChangedAt,
    ).toBeNull();
    // 48 h ahead: company policy tier 24 h -> 80 % of the fare
    const result = await c.cancelOwnBooking(booker, booking.bookingReference);
    expect(result.refund).toMatchObject({ refundPercentage: '80' });
  });

  it('cancel trip: unpaid bookings voided, paid ones refunded in full, the trip records who and why', async () => {
    const paid = await paidBooking(trips.cancel, [
      { fullName: 'F40 Cancel One', seatNumber: '1' },
      { fullName: 'F40 Cancel Two', phone: '0978000622', seatNumber: '2' },
    ]);
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: 'ORD-F40-PENDING' } } }),
    );
    await s.createBooking(
      {
        tripId: trips.cancel,
        passengers: [{ fullName: 'F40 Pending', seatNumber: '3' }],
      } as CreateBookingDTO,
      asBooker,
    );
    mockedSendSMS.mockClear();
    expect(
      await failure(() =>
        c.cancelTrip(staff(admin2, ids.company2), trips.cancel, 'x'),
      ),
    ).toEqual({ status: 404, message: 'Trip not found.' });

    const result = await c.cancelTrip(
      staff(admin1, ids.company1),
      trips.cancel,
      '  Bus breakdown ',
    );
    expect(result).toMatchObject({
      tripId: trips.cancel,
      status: 'cancelled',
      reason: 'Bus breakdown',
      unpaidBookingsCancelled: 1,
      refunds: [
        {
          bookingReference: paid.bookingReference,
          seats: ['1', '2'],
          refundAmount: sumOf(paid.passengers),
        },
      ],
      refundTotal: sumOf(paid.passengers),
    });
    expect(
      await prisma.trip.findUniqueOrThrow({
        where: { id: trips.cancel },
        select: { status: true, cancelledById: true, cancellationReason: true },
      }),
    ).toEqual({
      status: 'cancelled',
      cancelledById: admin1,
      cancellationReason: 'Bus breakdown',
    });
    const bookings = await prisma.booking.findMany({
      where: { tripId: trips.cancel },
      select: {
        status: true,
        cancellationReason: true,
        payments: { select: { status: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    expect(bookings).toEqual([
      {
        status: 'cancelled',
        cancellationReason: 'Trip cancelled by the company: Bus breakdown',
        payments: [{ status: 'completed' }],
      },
      {
        status: 'cancelled',
        cancellationReason: 'Trip cancelled by the company: Bus breakdown',
        payments: [{ status: 'cancelled' }],
      },
    ]);
    expect(await seatsOf(trips.cancel)).toEqual([
      '1:AVAILABLE',
      '2:AVAILABLE',
      '3:AVAILABLE',
      '4:AVAILABLE',
    ]);
    expect(await counters(trips.cancel)).toEqual({
      totalSeats: 4,
      availableSeats: 4,
      bookedSeats: 0,
    });
    const refund = await prisma.refund.findUniqueOrThrow({
      where: { refundReference: result.refunds[0].refundReference },
    });
    expect(refund).toMatchObject({
      reason: 'company_cancellation',
      status: 'pending',
      requestedById: admin1,
    });
    expect(refund.platformFeeRefunded.toFixed(2)).toBe(
      sumOf(paid.passengers, (p) => p.platformFee),
    );
    const passengers = await prisma.bookingPassenger.findMany({
      where: { bookingId: paid.id },
      select: { cancelledAt: true, refundId: true },
    });
    expect(
      passengers.every((p) => p.cancelledAt && p.refundId === refund.id),
    ).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const sms = smsTo();
    expect(sms.map(([to]) => to).sort()).toEqual([
      '0978000601',
      '0978000601',
      '0978000622',
    ]);
    expect(sms.map(([, m]) => m).join('\n')).toContain(
      `Booking ${paid.bookingReference} is cancelled. Refund ${sumOf(paid.passengers)} ETB: collect it from Selam Bus with refund ref. ${refund.refundReference} and this phone.`,
    );
    expect(sms.map(([, m]) => m).join('\n')).toContain('do not pay for it');

    // collected at the counter as in F29
    mockedSendSMS.mockClear();
    redis.store.clear();
    await c.requestCollectionCode(
      staff(admin1, ids.company1),
      refund.refundReference,
      '0978000601',
    );
    const code = /is (\d{6})\./.exec(smsTo()[0][1])![1];
    expect(
      await c.markRefundPaid(
        staff(admin1, ids.company1),
        refund.refundReference,
        '0978000601',
        code,
      ),
    ).toMatchObject({ status: 'processed' });
    redis.store.clear();
  });

  it('cancel trip: not twice, not after departure, not once a passenger boarded; no new bookings; no edits', async () => {
    const admin = staff(admin1, ids.company1);
    expect(await failure(() => c.cancelTrip(admin, trips.cancel))).toEqual({
      status: 409,
      message: 'This trip is already cancelled.',
    });
    expect(await failure(() => c.cancelTrip(admin, trips.gone))).toEqual({
      status: 409,
      message: 'The trip has already departed; it can no longer be cancelled.',
    });
    expect(
      await failure(() => t.update(admin, trips.cancel, { fare: 1 })),
    ).toEqual({
      status: 409,
      message: 'A cancelled or completed trip cannot be edited.',
    });
    expect(
      await failure(() =>
        s.createBooking(
          {
            tripId: trips.cancel,
            passengers: [{ fullName: 'Too Late', seatNumber: '4' }],
          } as CreateBookingDTO,
          asBooker,
        ),
      ),
    ).toMatchObject({ status: 409 });

    const boarded = await paidBooking(trips.boarded, [
      { fullName: 'F40 Boarded', seatNumber: '1' },
    ]);
    await prisma.bookingPassenger.updateMany({
      where: { bookingId: boarded.id },
      data: { isBoarded: true },
    });
    expect(await failure(() => c.cancelTrip(admin, trips.boarded))).toEqual({
      status: 409,
      message:
        'Passengers have already boarded this trip; it can no longer be cancelled.',
    });
    expect(
      (
        await prisma.trip.findUniqueOrThrow({
          where: { id: trips.boarded },
          select: { status: true },
        })
      ).status,
    ).toBe('scheduled');
  });

  it('a booking that starts while the trip is being cancelled waits, then is refused', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => (locked = resolve));
    // stands in for cancelTrip: the trip row locked for update, then cancelled
    const cancelling = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM trips WHERE id = ${trips.race}::uuid FOR UPDATE`;
        locked();
        await gate;
        await tx.trip.update({
          where: { id: trips.race },
          data: { status: 'cancelled' },
        });
      },
      { timeout: 20_000 },
    );
    await lockTaken;
    const booking = errorOf(() =>
      s.createBooking(
        {
          tripId: trips.race,
          passengers: [{ fullName: 'F40 Racer', seatNumber: '1' }],
        } as CreateBookingDTO,
        asBooker,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await cancelling;
    expect(await booking).toMatchObject({
      status: 409,
      message: 'This trip is no longer available for booking',
    });
    expect(await prisma.booking.count({ where: { tripId: trips.race } })).toBe(
      0,
    );
    expect(await seatsOf(trips.race)).toEqual([
      '1:AVAILABLE',
      '2:AVAILABLE',
      '3:AVAILABLE',
      '4:AVAILABLE',
    ]);
  });

  it('delete: only a trip that never had a booking', async () => {
    expect(
      await failure(() => t.remove(staff(admin2, ids.company2), trips.never)),
    ).toEqual({ status: 404, message: 'Trip not found.' });
    expect(
      await failure(() => t.remove(staff(admin1, ids.company1), trips.cancel)),
    ).toEqual({
      status: 409,
      message:
        'This trip has bookings and cannot be deleted. Cancel it instead.',
    });
    expect(await t.remove(superAdmin, trips.never)).toEqual({
      id: trips.never,
      deleted: true,
    });
    expect(
      await prisma.trip.findUnique({ where: { id: trips.never } }),
    ).toBeNull();
    expect(
      await prisma.tripSeat.count({ where: { tripId: trips.never } }),
    ).toBe(0);
  });
});

describe('F41: a passenger is never on two trips at overlapping times (BR05, BR11)', () => {
  const hour = 3_600_000;
  const trips = {
    a: randomUUID(), // +48 h to +54 h
    b: randomUUID(), // +50 h to +56 h: overlaps a
    c: randomUUID(), // +54 h to +60 h: right after a
    d: randomUUID(), // +72 h to +78 h: apart
  };
  const proxy1 = randomUUID();
  const proxy2 = randomUUID();
  const seller = randomUUID();
  let orders = 0;

  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  type P = { fullName: string; phone?: string; idNumber?: string };
  // seats 1-15 handed out per trip; 16 is kept for the race test
  const nextSeat = new Map<string, number>();
  const seatOn = (tripId: string) => {
    const n = (nextSeat.get(tripId) ?? 0) + 1;
    nextSeat.set(tripId, n);
    return String(n);
  };
  /** A booking with fresh seats; `as` signs in, else a guest with `contact`. */
  const book = (
    tripId: string,
    passengers: P[],
    options: { as?: string; contact?: string; sale?: boolean } = {},
  ) => {
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: `ORD-F41-${++orders}` } } }),
    );
    const data = {
      tripId,
      contactPersonName: 'F41 Contact',
      contactPersonPhone: options.contact ?? '0978000801',
      passengers: passengers.map((p) => ({
        idNumber: '',
        ...p,
        seatNumber: seatOn(tripId),
      })),
    } as CreateBookingDTO;
    if (options.sale) {
      return s.createBooking(data, null, {
        salesUserId: seller,
        companyId: ids.company1,
        payment: 'cash',
      });
    }
    return s.createBooking(
      data,
      options.as ? { userId: options.as, realm: 'PASSANGER' } : null,
    );
  };
  const refused = (name: string) => ({
    status: 409,
    message: `${name} already has a booked trip at an overlapping time (the same phone or ID).`,
  });

  beforeAll(async () => {
    await prisma.user.createMany({
      data: [
        [proxy1, '0978000811', 'PASSANGER', 'PASSANGER', null],
        [proxy2, '0978000812', 'PASSANGER', 'PASSANGER', null],
        [seller, '0978000813', 'SALES', 'TRANSPORT_COMPANY', ids.company1],
      ].map(([id, phone, role, realm, companyId]) => ({
        id: id!,
        firstName: 'F41',
        lastName: 'User',
        phone: phone!,
        role: role as never,
        realm: realm as never,
        companyId,
      })),
    });
    const now = Date.now();
    for (const [id, offset] of [
      [trips.a, 48],
      [trips.b, 50],
      [trips.c, 54],
      [trips.d, 72],
    ] as const) {
      const dep = new Date(
        Math.floor((now + 48 * hour) / 60_000) * 60_000 + (offset - 48) * hour,
      );
      const arr = new Date(dep.getTime() + 6 * hour);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
                ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 16, 16, 0,
                'scheduled', ${dep}, ${arr}, ${day(5)}, ${day(5)})`;
      for (let n = 1; n <= 16; n++) {
        const seatNumber = String(n);
        await prisma.$executeRaw`
          INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
      }
    }
  });

  it('the same own phone, in any spelling, cannot be on overlapping trips; back-to-back is fine', async () => {
    const abebe = { fullName: 'Abebe Kebede', phone: '0978000821' };
    await book(trips.a, [abebe], { contact: '0978000821' });
    expect(
      await failure(() => book(trips.b, [abebe], { contact: '0978000821' })),
    ).toEqual(refused('Abebe Kebede'));
    expect(
      await failure(() =>
        book(trips.b, [{ ...abebe, phone: '+251978000821' }], {
          contact: '+251978000821',
        }),
      ),
    ).toEqual(refused('Abebe Kebede'));
    // the same person, twice on the same trip
    expect(
      await failure(() => book(trips.a, [abebe], { contact: '0978000821' })),
    ).toEqual(refused('Abebe Kebede'));
    // arrives as the next trip leaves; another day
    await book(trips.c, [abebe], { contact: '0978000821' });
    await book(trips.d, [abebe], { contact: '0978000821' });
  });

  it('a national ID identifies the passenger too, whatever its case or spaces', async () => {
    await book(
      trips.a,
      [{ fullName: 'Child With Id', idNumber: 'ET-41-001' }],
      {
        contact: '0978000831',
      },
    );
    expect(
      await failure(() =>
        book(trips.b, [{ fullName: 'Same Child', idNumber: ' et-41-001 ' }], {
          contact: '0978000832',
        }),
      ),
    ).toEqual(refused('Same Child'));
    expect(
      await failure(() =>
        book(
          trips.d,
          [
            { fullName: 'Twin One', idNumber: 'ET-41-002' },
            { fullName: 'Twin Two', idNumber: 'et-41-002' },
          ],
          { contact: '0978000833' },
        ),
      ),
    ).toEqual({
      status: 400,
      message:
        'Twin Two appears more than once in this booking (the same national ID).',
    });
  });

  it("a phone shared by a booking's passengers is a contact number, not an identity", async () => {
    const family = '0978000841';
    await book(
      trips.a,
      [
        { fullName: 'Mother', phone: family },
        { fullName: 'Child One', phone: family },
        { fullName: 'Child Two', phone: family },
      ],
      { contact: family },
    );
    // the mother alone on an overlapping trip: her phone identified nobody there
    await book(trips.b, [{ fullName: 'Mother', phone: family }], {
      contact: family,
    });
    // now it identifies her: not again on an overlapping trip
    expect(
      await failure(() =>
        book(trips.a, [{ fullName: 'Mother', phone: family }], {
          contact: family,
        }),
      ),
    ).toEqual(refused('Mother'));
    // passengers without phone or ID are not checked
    await book(trips.b, [{ fullName: 'Child One' }], { contact: family });
  });

  it('a live hold counts; an expired hold or a cancelled seat does not', async () => {
    const hold = { fullName: 'Hold Person', phone: '0978000851' };
    const held = await book(trips.a, [hold], { contact: '0978000851' });
    expect(
      await failure(() => book(trips.b, [hold], { contact: '0978000851' })),
    ).toEqual(refused('Hold Person'));
    await prisma.booking.update({
      where: { id: held.booking.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const second = await book(trips.b, [hold], { contact: '0978000851' });
    expect(
      await failure(() => book(trips.c, [hold], { contact: '0978000851' })),
    ).toEqual(refused('Hold Person'));
    await prisma.bookingPassenger.updateMany({
      where: { bookingId: second.booking.id },
      data: { cancelledAt: new Date() },
    });
    await book(trips.c, [hold], { contact: '0978000851' });
  });

  it('BR11 and BR05: the same proxy booker, another proxy booker, or a sales counter', async () => {
    const lulit = { fullName: 'Lulit Proxy', phone: '0978000861' };
    await book(trips.a, [lulit], { as: proxy1 });
    expect(await failure(() => book(trips.b, [lulit], { as: proxy1 }))).toEqual(
      refused('Lulit Proxy'),
    );
    expect(
      await failure(() =>
        book(trips.b, [{ fullName: 'Friend', phone: '0978000862' }, lulit], {
          as: proxy2,
        }),
      ),
    ).toEqual(refused('Lulit Proxy'));
    expect(
      await failure(() =>
        book(trips.b, [lulit], { contact: '0978000863', sale: true }),
      ),
    ).toEqual(refused('Lulit Proxy'));
    // nothing was held for the refused bookings
    expect(
      await prisma.booking.count({
        where: {
          tripId: trips.b,
          passengers: {
            some: { passenger: { phoneNumber: '0978000861' } },
          },
        },
      }),
    ).toBe(0);
  });

  it('two checkouts for the same person on overlapping trips at once: exactly one wins', async () => {
    const racer = { fullName: 'Race Person', phone: '0978000871' };
    mockedPost.mockImplementation(() =>
      Promise.resolve({ data: { data: { order_id: `ORD-F41-R${++orders}` } } }),
    );
    try {
      const results = await Promise.allSettled([
        s.createBooking({
          tripId: trips.a,
          contactPersonName: 'Race',
          contactPersonPhone: racer.phone,
          passengers: [{ ...racer, seatNumber: '16', idNumber: '' }],
        } as CreateBookingDTO),
        s.createBooking({
          tripId: trips.b,
          contactPersonName: 'Race',
          contactPersonPhone: racer.phone,
          passengers: [{ ...racer, seatNumber: '16', idNumber: '' }],
        } as CreateBookingDTO),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([
        'fulfilled',
        'rejected',
      ]);
      const rejected = results.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      )!;
      expect((rejected.reason as Error).message).toBe(
        refused('Race Person').message,
      );
    } finally {
      mockedPost.mockReset();
      mockedPost.mockImplementation(() =>
        Promise.resolve({ data: { data: { order_id: 'ORD-1' } } }),
      );
    }
  });
});

describe('F42: saved passengers (PB09, PR01–PR07)', () => {
  const hour = 3_600_000;
  const trips = {
    e: randomUUID(), // +120 h to +126 h
    f: randomUUID(), // +122 h to +128 h: overlaps e
    g: randomUUID(), // +150 h to +156 h: apart
  };
  const owner = randomUUID();
  const other = randomUUID();
  const seller = randomUUID();
  let saved: SavedPassengersService;
  let orders = 0;

  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  const nextSeat = new Map<string, number>();
  const seatOn = (tripId: string) => {
    const n = (nextSeat.get(tripId) ?? 0) + 1;
    nextSeat.set(tripId, n);
    return String(n);
  };
  type P = {
    fullName?: string;
    phone?: string;
    idNumber?: string;
    savedPassengerId?: string;
    save?: boolean;
    seatNumber?: string;
  };
  /** A booking with fresh seats; `as` signs in, else a guest. */
  const book = (
    tripId: string,
    passengers: P[],
    options: { as?: string; sale?: boolean } = {},
  ) => {
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: `ORD-F42-${++orders}` } } }),
    );
    const data = {
      tripId,
      contactPersonName: 'F42 Guest',
      contactPersonPhone: '0978000901',
      passengers: passengers.map((p) => ({
        seatNumber: seatOn(tripId),
        ...p,
      })),
    } as CreateBookingDTO;
    if (options.sale) {
      return s.createBooking(data, null, {
        salesUserId: seller,
        companyId: ids.company1,
        payment: 'cash',
      });
    }
    return s.createBooking(
      data,
      options.as ? { userId: options.as, realm: 'PROXY_BOOKER' } : null,
    );
  };
  /** The booking's seats in seat-number order. */
  const seatsOf = async (bookingId: string) =>
    (
      await prisma.bookingPassenger.findMany({
        where: { bookingId },
        select: {
          seatNumber: true,
          savedPassengerId: true,
          passenger: {
            select: { fullName: true, phoneNumber: true, idNumber: true },
          },
        },
      })
    ).sort((a, b) => Number(a.seatNumber) - Number(b.seatNumber));

  beforeAll(async () => {
    saved = new SavedPassengersService(prisma);
    await prisma.user.createMany({
      data: [
        [owner, '0978000911', 'PASSANGER', 'PROXY_BOOKER', null],
        [other, '0978000912', 'PASSANGER', 'PASSANGER', null],
        [seller, '0978000913', 'SALES', 'TRANSPORT_COMPANY', ids.company1],
      ].map(([id, phone, role, realm, companyId]) => ({
        id: id!,
        firstName: 'F42',
        lastName: 'Owner',
        phone: phone!,
        role: role as never,
        realm: realm as never,
        companyId,
      })),
    });
    const now = Date.now();
    for (const [id, offset] of [
      [trips.e, 120],
      [trips.f, 122],
      [trips.g, 150],
    ] as const) {
      const dep = new Date(
        Math.floor((now + 120 * hour) / 60_000) * 60_000 +
          (offset - 120) * hour,
      );
      const arr = new Date(dep.getTime() + 6 * hour);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
                ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 16, 16, 0,
                'scheduled', ${dep}, ${arr}, ${day(5)}, ${day(5)})`;
      for (let n = 1; n <= 16; n++) {
        const seatNumber = String(n);
        await prisma.$executeRaw`
          INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
      }
    }
  });

  afterAll(() => {
    // calls refused before StarPay leave their queued order ids unused
    mockedPost.mockReset();
    mockedPost.mockImplementation(() =>
      Promise.resolve({ data: { data: { order_id: 'ORD-1' } } }),
    );
  });

  it('the list: own entries only, by name; one spelling per phone and ID; search; paging', async () => {
    const almaz = await saved.create(owner, {
      fullName: '  Almaz Bekele ',
      phone: '+251978000921',
      idNumber: ' et-42-001 ',
      label: 'Mother',
    });
    expect(almaz).toMatchObject({
      fullName: 'Almaz Bekele',
      phone: '0978000921',
      idNumber: 'ET-42-001',
      label: 'Mother',
    });
    // a phone may repeat (a child saved with the family phone)
    await saved.create(owner, {
      fullName: 'Dawit Abebe',
      phone: '0978000921',
      label: 'Son',
    });
    await saved.create(owner, { fullName: 'Bethel Kassa' });
    await saved.create(other, { fullName: 'Not Yours', idNumber: 'ET-42-001' });

    const all = await saved.list(owner, { page: 1, limit: 10 });
    expect(all.data.map((p) => p.fullName)).toEqual([
      'Almaz Bekele',
      'Bethel Kassa',
      'Dawit Abebe',
    ]);
    expect(all.meta.totalItems).toBe(3);
    const names = async (search: string) =>
      (await saved.list(owner, { page: 1, limit: 10, search })).data.map(
        (p) => p.fullName,
      );
    expect(await names('son')).toEqual(['Dawit Abebe']); // label
    expect(await names('+251978000921')).toEqual([
      'Almaz Bekele',
      'Dawit Abebe',
    ]);
    expect(await names('et-42')).toEqual(['Almaz Bekele']);
    expect(await names('not yours')).toEqual([]);
    const page2 = await saved.list(owner, { page: 2, limit: 2 });
    expect(page2.data.map((p) => p.fullName)).toEqual(['Dawit Abebe']);
    expect(page2.meta).toMatchObject({ totalPages: 2, hasPreviousPage: true });

    // a national ID once per account, whatever its case or spaces
    const duplicate = {
      status: 409,
      message:
        'A saved passenger with this national ID is already in your list.',
    };
    expect(
      await failure(() =>
        saved.create(owner, { fullName: 'Someone', idNumber: 'Et-42-001' }),
      ),
    ).toEqual(duplicate);
    const bethel = all.data.find((p) => p.fullName === 'Bethel Kassa')!;
    expect(
      await failure(() =>
        saved.update(owner, bethel.id, { idNumber: ' ET-42-001' }),
      ),
    ).toEqual(duplicate);
  });

  it("edit and delete: only one's own entries; cleared fields; nothing to change", async () => {
    const entry = await saved.create(owner, {
      fullName: 'Edit Me',
      phone: '0978000922',
      label: 'Friend',
    });
    const notFound = { status: 404, message: 'Saved passenger not found.' };
    expect(await failure(() => saved.get(other, entry.id))).toEqual(notFound);
    expect(
      await failure(() => saved.update(other, entry.id, { fullName: 'X' })),
    ).toEqual(notFound);
    expect(await failure(() => saved.remove(other, entry.id))).toEqual(
      notFound,
    );
    expect(await failure(() => saved.update(owner, entry.id, {}))).toEqual({
      status: 400,
      message: 'Nothing to change.',
    });

    expect(
      await saved.update(owner, entry.id, {
        fullName: 'Edited Name',
        phone: null,
        label: null,
        idNumber: 'et-42-009',
      }),
    ).toMatchObject({
      fullName: 'Edited Name',
      phone: null,
      label: null,
      idNumber: 'ET-42-009',
    });
    expect(await saved.remove(owner, entry.id)).toEqual({
      id: entry.id,
      deleted: true,
    });
    expect(await failure(() => saved.remove(owner, entry.id))).toEqual(
      notFound,
    );
  });

  it('validation: a name is required; phone, ID and label are checked', async () => {
    const problems = async (dto: object, cls: new () => object) =>
      (await validate(plainToInstance(cls, dto))).map((e) => e.property);
    expect(
      await problems(
        { fullName: '  ', phone: '12345', label: 'x'.repeat(31) },
        CreateSavedPassengerDto,
      ),
    ).toEqual(['fullName', 'phone', 'label']);
    expect(
      await problems(
        { fullName: 'Ok', phone: '', idNumber: '', label: '' },
        CreateSavedPassengerDto,
      ),
    ).toEqual([]);
    expect(await problems({ fullName: null }, UpdateSavedPassengerDto)).toEqual(
      ['fullName'],
    );
    expect(
      await problems({ phone: null, label: null }, UpdateSavedPassengerDto),
    ).toEqual([]);
    // a booking passenger needs a name, unless a saved passenger is given
    const passengerProblems = async (passenger: object) =>
      (
        await validate(
          plainToInstance(CreateBookingDTO, {
            tripId: trips.e,
            passengers: [{ seatNumber: '1', ...passenger }],
          }),
        )
      ).length;
    expect(await passengerProblems({})).toBe(1);
    expect(await passengerProblems({ savedPassengerId: randomUUID() })).toBe(0);
    expect(
      await passengerProblems({ savedPassengerId: 'nope', save: 'yes' }),
    ).toBe(1);
  });

  it('booking a saved passenger copies their details; later edits or a delete never change the booking', async () => {
    const mother = await saved.create(owner, {
      fullName: 'Hirut Tadesse',
      phone: '0978000931',
      idNumber: 'ET-42-100',
      label: 'Mom',
    });
    const result = await book(
      trips.e,
      [
        // details sent alongside are ignored
        {
          savedPassengerId: mother.id,
          fullName: 'Typo Name',
          phone: '0978000999',
        },
        { fullName: 'Walk In', phone: '0978000932' },
      ],
      { as: owner },
    );
    const seats = await seatsOf(result.booking.id);
    expect(seats.map((p) => [p.passenger, p.savedPassengerId])).toEqual([
      [
        {
          fullName: 'Hirut Tadesse',
          phoneNumber: '0978000931',
          idNumber: 'ET-42-100',
        },
        mother.id,
      ],
      [
        { fullName: 'Walk In', phoneNumber: '0978000932', idNumber: null },
        null,
      ],
    ]);
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: result.booking.id },
      select: { bookingType: true, bookerId: true },
    });
    expect(booking).toEqual({ bookingType: 'proxy', bookerId: owner });

    // my bookings, narrowed to her, shows the link
    const mine = await s.getMyBookings(owner, {
      page: 1,
      limit: 10,
      savedPassengerId: mother.id,
    });
    expect(mine.data.map((b) => b.id)).toEqual([result.booking.id]);
    expect(
      mine.data[0].passengers.map((p) => [p.passengerName, p.savedPassengerId]),
    ).toEqual([
      ['Hirut Tadesse', mother.id],
      ['Walk In', null],
    ]);
    // another account sees nothing for her
    expect(
      (
        await s.getMyBookings(other, {
          page: 1,
          limit: 10,
          savedPassengerId: mother.id,
        })
      ).data,
    ).toEqual([]);

    await saved.update(owner, mother.id, { fullName: 'Hirut T. Renamed' });
    expect((await seatsOf(result.booking.id))[0].passenger.fullName).toBe(
      'Hirut Tadesse',
    );
    await saved.remove(owner, mother.id);
    const after = await seatsOf(result.booking.id);
    expect(after[0]).toMatchObject({
      savedPassengerId: null,
      passenger: { fullName: 'Hirut Tadesse', phoneNumber: '0978000931' },
    });
  });

  it("the overlap rule applies to a saved passenger's copied phone and ID", async () => {
    const brother = await saved.create(owner, {
      fullName: 'Yonas Girma',
      idNumber: 'ET-42-200',
    });
    await book(trips.e, [{ savedPassengerId: brother.id }], { as: owner });
    expect(
      await failure(() =>
        book(trips.f, [{ savedPassengerId: brother.id }], { as: owner }),
      ),
    ).toEqual({
      status: 409,
      message:
        'Yonas Girma already has a booked trip at an overlapping time (the same phone or ID).',
    });
    await book(trips.g, [{ savedPassengerId: brother.id }], { as: owner });
  });

  it('only the signed-in owner may use or save entries; each once per booking', async () => {
    const entry = await saved.create(owner, { fullName: 'Owned Entry' });
    const heldBefore = await prisma.tripSeat.count({
      where: { tripId: trips.g, status: { not: 'AVAILABLE' } },
    });
    const signIn = {
      status: 400,
      message: 'Only a signed-in passenger can use or save saved passengers.',
    };
    expect(
      await failure(() => book(trips.g, [{ savedPassengerId: entry.id }])),
    ).toEqual(signIn);
    expect(
      await failure(() =>
        book(trips.g, [
          { fullName: 'Guest Save', phone: '0978000901', save: true },
        ]),
      ),
    ).toEqual(signIn);
    expect(
      await failure(() =>
        book(trips.g, [{ fullName: 'Sale Save', save: true }], { sale: true }),
      ),
    ).toEqual(signIn);
    expect(
      await failure(() =>
        book(trips.g, [{ savedPassengerId: entry.id }], { as: other }),
      ),
    ).toEqual({ status: 404, message: 'Saved passenger not found.' });
    expect(
      await failure(() =>
        book(
          trips.g,
          [{ savedPassengerId: entry.id }, { savedPassengerId: entry.id }],
          { as: owner },
        ),
      ),
    ).toEqual({
      status: 400,
      message:
        'The same saved passenger appears more than once in this booking.',
    });
    expect(
      await failure(() =>
        book(trips.g, [{ phone: '0978000941' }], { as: owner }),
      ),
    ).toEqual({
      status: 400,
      message: "Each passenger needs a full name or a saved passenger's id.",
    });
    // nothing was held
    expect(
      await prisma.tripSeat.count({
        where: { tripId: trips.g, status: { not: 'AVAILABLE' } },
      }),
    ).toBe(heldBefore);
  });

  it('"save" adds passengers to the list, reusing an entry with the same ID, or the same name and phone', async () => {
    const countFor = () =>
      prisma.savedPassenger.count({ where: { ownerId: owner } });
    const before = await countFor();
    const first = await book(
      trips.g,
      [
        { fullName: 'Selam Ayele', idNumber: 'et-42-300', save: true },
        { fullName: 'Kid Ayele', phone: '0978000951', save: true },
        // the account holder is never saved
        { fullName: 'F42 Owner', save: true },
        { fullName: 'Not Saved', phone: '0978000952' },
      ],
      { as: owner },
    );
    expect(await countFor()).toBe(before + 2);
    const selam = await prisma.savedPassenger.findFirstOrThrow({
      where: { ownerId: owner, idNumber: 'ET-42-300' },
    });
    expect(selam).toMatchObject({ fullName: 'Selam Ayele', label: null });
    const linked = (await seatsOf(first.booking.id)).map((p) => [
      p.passenger.fullName,
      p.savedPassengerId !== null,
    ]);
    expect(linked).toEqual([
      ['Selam Ayele', true],
      ['Kid Ayele', true],
      ['F42 Owner', false],
      ['Not Saved', false],
    ]);

    // the same people again: the entries are reused (another name with the ID too)
    const second = await book(
      trips.e,
      [
        { fullName: 'Selam A.', idNumber: ' ET-42-300 ', save: true },
        { fullName: 'kid ayele', phone: '+251978000951', save: true },
      ],
      { as: owner },
    );
    expect(await countFor()).toBe(before + 2);
    const again = await seatsOf(second.booking.id);
    expect(again.map((p) => p.savedPassengerId)).toEqual([
      selam.id,
      (await seatsOf(first.booking.id))[1].savedPassengerId,
    ]);

    // "N trips booked" counts paid bookings only (decision 2026-12-31)
    const tripCount = async () => (await saved.get(owner, selam.id)).tripCount;
    expect(await tripCount()).toBe(0);
    await prisma.booking.update({
      where: { id: first.booking.id },
      data: { status: 'confirmed' },
    });
    expect(await tripCount()).toBe(1);
    await prisma.booking.update({
      where: { id: first.booking.id },
      data: { status: 'pending' },
    });

    // a refused booking saves nothing
    expect(
      await failure(() =>
        book(
          trips.g,
          [
            {
              fullName: 'Late Saver',
              idNumber: 'ET-42-301',
              save: true,
              seatNumber: '1',
            },
          ],
          { as: owner },
        ),
      ),
    ).toMatchObject({ status: 409 });
    expect(await countFor()).toBe(before + 2);
  });
});

describe('F43: company commission on the seat fares of bookings paid online (AD02, BR04)', () => {
  const hour = 3_600_000;
  const tripId = randomUUID();
  const booker = randomUUID();
  const seller = randomUUID();
  let orders = 0;
  let seat = 0;
  let addedFee: string | null = null;

  const setCommission = (type: 'percentage' | 'fixed', value: string) =>
    prisma.transportCompany.update({
      where: { id: ids.company1 },
      data: {
        commissionType: type,
        commissionValue: new Prisma.Decimal(value),
      },
    });
  /** Holds `count` seats online; returns the booking's order number. */
  const hold = async (count: number) => {
    const order = `ORD-F43-${++orders}`;
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: order } } }),
    );
    await s.createBooking(
      {
        tripId,
        passengers: Array.from({ length: count }, (_, i) => ({
          fullName: `F43 Passenger ${orders}-${i}`,
          seatNumber: String(++seat),
        })),
      } as CreateBookingDTO,
      { userId: booker, realm: 'PASSANGER' },
    );
    return order;
  };
  const pay = (order: string) =>
    s.starpayCallback({ billRefNo: order, status: 'PAID' });
  const commissionOf = async (where: Prisma.BookingWhereInput) => {
    const b = await prisma.booking.findFirstOrThrow({
      where,
      select: {
        fare: true,
        commissionType: true,
        commissionRate: true,
        commissionAmount: true,
        passengers: {
          select: {
            commissionAmount: true,
            totalAmount: true,
            platformFee: true,
          },
          orderBy: { seatNumber: 'asc' },
        },
      },
    });
    return {
      fare: b.fare.toFixed(2),
      type: b.commissionType,
      rate: b.commissionRate?.toFixed(2) ?? null,
      amount: b.commissionAmount?.toFixed(2) ?? null,
      seats: b.passengers.map((p) => p.commissionAmount?.toFixed(2) ?? null),
      serviceFees: b.passengers.map((p) => p.platformFee.toFixed(2)),
    };
  };

  beforeAll(async () => {
    await prisma.user.createMany({
      data: [
        [booker, '0978004301', 'PASSANGER', 'PASSANGER', null],
        [seller, '0978004302', 'SALES', 'TRANSPORT_COMPANY', ids.company1],
      ].map(([id, phone, role, realm, companyId]) => ({
        id: id!,
        firstName: 'F43',
        lastName: 'User',
        phone: phone!,
        role: role as never,
        realm: realm as never,
        companyId,
      })),
    });
    // a service fee, to show it is not part of the commission base
    const fee = await prisma.platformFee.findFirst({
      where: {
        enabled: true,
        OR: [{ companyId: ids.company1 }, { companyId: null }],
      },
    });
    if (!fee) {
      addedFee = (
        await prisma.platformFee.create({
          data: {
            type: 'fixed',
            value: new Prisma.Decimal(20),
            enabled: true,
            companyId: ids.company1,
            createdById: ids.admin,
          },
        })
      ).id;
    }
    const dep = new Date(
      Math.floor((Date.now() + 300 * hour) / 60_000) * 60_000,
    );
    const arr = new Date(dep.getTime() + 6 * hour);
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${tripId}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
              ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 333.33, 333.33, 16, 16, 0,
              'scheduled', ${dep}, ${arr}, ${day(5)}, ${day(5)})`;
    for (let n = 1; n <= 16; n++) {
      const seatNumber = String(n);
      await prisma.$executeRaw`
        INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
        VALUES (${tripId}::uuid, ${seatNumber}, ${day(5)}, ${day(5)})`;
    }
  });

  afterAll(async () => {
    await setCommission('percentage', '5');
    if (addedFee) await prisma.platformFee.delete({ where: { id: addedFee } });
  });

  it('a percentage of each seat fare, recorded when paid; the service fee is not part of it', async () => {
    await setCommission('percentage', '7.5');
    const order = await hold(2);
    // nothing before payment
    expect(await commissionOf({ orderNumber: order })).toMatchObject({
      type: null,
      rate: null,
      amount: null,
      seats: [null, null],
    });
    await pay(order);
    const paid = await commissionOf({ orderNumber: order });
    expect(paid).toMatchObject({
      fare: '666.66',
      type: 'percentage',
      rate: '7.50',
      // 7.5 % of 333.33 = 24.99975 -> 25.00 per seat
      amount: '50.00',
      seats: ['25.00', '25.00'],
    });
    expect(paid.serviceFees.every((fee) => fee !== '0.00')).toBe(true);
    // a repeated callback changes nothing
    await setCommission('percentage', '9');
    await pay(order);
    expect(await commissionOf({ orderNumber: order })).toEqual(paid);
  });

  it('the setting when paid counts: a change applies to bookings paid afterwards, even if held before', async () => {
    await setCommission('percentage', '5');
    const heldEarlier = await hold(1);
    await setCommission('fixed', '40');
    await pay(heldEarlier);
    expect(await commissionOf({ orderNumber: heldEarlier })).toMatchObject({
      type: 'fixed',
      rate: '40.00',
      amount: '40.00',
      seats: ['40.00'],
    });
    // a fixed amount is never more than the fare
    await setCommission('fixed', '400');
    const capped = await hold(1);
    await pay(capped);
    expect(await commissionOf({ orderNumber: capped })).toMatchObject({
      amount: '333.33',
      seats: ['333.33'],
    });
  });

  it('a refunded seat keeps its commission', async () => {
    await setCommission('percentage', '10');
    const order = await hold(2);
    await pay(order);
    const before = await commissionOf({ orderNumber: order });
    expect(before).toMatchObject({
      amount: '66.66',
      seats: ['33.33', '33.33'],
    });
    const booking = await prisma.booking.findFirstOrThrow({
      where: { orderNumber: order },
      select: { bookingReference: true },
    });
    const cancellations = new BookingCancellationService(
      prisma,
      new SeatInventoryService(),
      s,
      redis as unknown as Redis,
    );
    const firstSeat = String(seat - 1);
    await cancellations.cancelOwnBooking(booker, booking.bookingReference, [
      firstSeat,
    ]);
    expect(
      await prisma.bookingPassenger.count({
        where: { tripId, seatNumber: firstSeat, cancelledAt: { not: null } },
      }),
    ).toBe(1);
    expect(await commissionOf({ orderNumber: order })).toEqual(before);
  });

  it('a cash counter sale carries no commission; a counter sale paid by StarPay does', async () => {
    await setCommission('percentage', '7.5');
    const sale = (payment: 'cash' | 'starpay') => {
      const order = `ORD-F43-${++orders}`;
      // a cash sale never calls StarPay
      if (payment === 'starpay') {
        mockedPost.mockImplementationOnce(() =>
          Promise.resolve({ data: { data: { order_id: order } } }),
        );
      }
      return s
        .createBooking(
          {
            tripId,
            contactPersonName: 'Counter Customer',
            contactPersonPhone: '0978004303',
            passengers: [
              { fullName: `F43 Counter ${orders}`, seatNumber: String(++seat) },
            ],
          } as CreateBookingDTO,
          null,
          { salesUserId: seller, companyId: ids.company1, payment },
        )
        .then(() => order);
    };
    await sale('cash');
    expect(
      await commissionOf({
        tripId,
        createdById: seller,
        payments: { some: { paymentMethod: 'cash' } },
      }),
    ).toMatchObject({
      type: null,
      rate: null,
      amount: '0.00',
      seats: ['0.00'],
    });

    const online = await sale('starpay');
    await pay(online);
    expect(await commissionOf({ orderNumber: online })).toMatchObject({
      type: 'percentage',
      amount: '25.00',
    });
  });
});

describe('F44: SMS records, retries and broadcasts (CLAUDE.md §7.6, AD07)', () => {
  const minute = 60_000;
  const hour = 60 * minute;
  const company = randomUUID();
  const trip = randomUUID();
  const otherTrip = randomUUID();
  const staff = [randomUUID(), randomUUID(), randomUUID()];
  let notifications: NotificationService;
  let refs = 0;

  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  const row = (id: string) =>
    prisma.notification.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        attempts: true,
        nextAttemptAt: true,
        sentAt: true,
        lastError: true,
      },
    });
  /** A booking message due now, as if its sender had stopped. */
  const dueMessage = async (phone: string, text = 'Hello') =>
    (
      await prisma.notification.create({
        data: {
          kind: 'booking',
          phone,
          message: text,
          nextAttemptAt: new Date(Date.now() - 1000),
        },
        select: { id: true },
      })
    ).id;

  beforeAll(async () => {
    notifications = new NotificationService(prisma);
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                       status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${company}::uuid, 'LIC-F44', 'F44 Bus', '0911111144', 'Addis Ababa', 'Addis Ababa',
              'ACTIVE', 7.5, ${day(1)}, ${day(1)})`;
    for (const [id, offset] of [
      [trip, 48],
      [otherTrip, 24 * 30],
    ] as const) {
      const dep = new Date(
        Math.floor((Date.now() + offset * hour) / minute) * minute,
      );
      const fleet = await fleetOf(company);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${company}::uuid, ${fleet.route}::uuid, ${fleet.bus}::uuid,
                ${fleet.driver}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 10, 10, 0,
                'scheduled', ${dep}, ${new Date(dep.getTime() + 6 * hour)}, ${day(5)}, ${day(5)})`;
    }
    // bookings on the company's trips: paid (two phones, one shared), cancelled, pending
    const booking = async (
      tripId: string,
      status: string,
      contactPhone: string,
      seats: { seat: string; phone: string | null; cancelled?: boolean }[],
    ) => {
      const id = randomUUID();
      const ref = `BT-F44${String(++refs).padStart(5, '0')}`;
      await prisma.$executeRaw`
        INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee",
                              "totalAmount", "bookingReference", "contactPhone", "contactName")
        VALUES (${id}::uuid, ${tripId}::uuid, ${status}::bookings_status_enum, 'proxy',
                500, 0, 500, ${ref}, ${contactPhone}, 'F44 Contact')`;
      for (const s of seats) {
        const seatId = randomUUID();
        const passengerId = randomUUID();
        await prisma.$executeRaw`
          INSERT INTO trip_seats (id, "tripId", "seatNumber", status, "bookingId")
          VALUES (${seatId}::uuid, ${tripId}::uuid, ${s.seat},
                  ${status === 'pending' ? 'HELD' : status === 'cancelled' ? 'AVAILABLE' : 'BOOKED'}::trip_seats_status_enum,
                  ${status === 'cancelled' ? null : id}::uuid)`;
        await prisma.$executeRaw`
          INSERT INTO passengers (id, "fullName", "phoneNumber") VALUES (${passengerId}::uuid, 'F44 P', ${s.phone})`;
        await prisma.$executeRaw`
          INSERT INTO booking_passengers ("bookingId", "passengerId", "tripSeatId", "tripId",
                                          "seatNumber", "totalAmount", "cancelledAt")
          VALUES (${id}::uuid, ${passengerId}::uuid, ${seatId}::uuid, ${tripId}::uuid, ${s.seat}, 500,
                  ${s.cancelled ? new Date() : null})`;
      }
    };
    await booking(trip, 'confirmed', '0978004401', [
      { seat: '1', phone: '0978004411' },
      { seat: '2', phone: null }, // the contact's phone
      { seat: '3', phone: '+251978004411' }, // the same number again
      { seat: '4', phone: '0978004412', cancelled: true },
    ]);
    await booking(trip, 'cancelled', '0978004402', [
      { seat: '5', phone: '0978004413' },
    ]);
    await booking(trip, 'pending', '0978004403', [
      { seat: '6', phone: '0978004414' },
    ]);
    await booking(otherTrip, 'confirmed', '0978004404', [
      { seat: '1', phone: null },
    ]);
    await prisma.user.createMany({
      data: staff.map((id, i) => ({
        id,
        firstName: 'F44',
        lastName: 'Staff',
        phone: `097800442${i}`,
        role: 'SALES' as never,
        realm: 'TRANSPORT_COMPANY' as never,
        companyId: company,
        enabled: i < 2,
      })),
    });
  });

  afterEach(() => {
    mockedSendSMS.mockReset();
    mockedSendSMS.mockImplementation(() => Promise.resolve(true));
  });

  it('booking messages are written with the change that causes them; a rolled-back change has none', async () => {
    // the earlier flows of this suite: confirmations, cancellations, trip cancellation, schedule changes,
    // and (F45) the rating prompts of the trip completed in F30
    const kinds = await prisma.notification.groupBy({
      by: ['kind'],
      where: { bookingId: { not: null } },
      _count: { _all: true },
    });
    expect(kinds.map((k) => k.kind).sort()).toEqual([
      'booking',
      'cancellation',
      'rating',
      'schedule_change',
    ]);
    expect(
      await prisma.notification.count({
        where: {
          kind: { in: ['booking', 'cancellation', 'schedule_change'] },
          message: null,
        },
      }),
    ).toBe(0);

    const phone = '0978004431';
    await errorOf(() =>
      prisma.$transaction(async (tx) => {
        await queueSms(tx, [{ kind: 'booking', phone, message: 'Ticket' }]);
        throw new Error('rolled back');
      }),
    );
    expect(await prisma.notification.count({ where: { phone } })).toBe(0);

    // queued: leased to the sender, then sent
    const items = await prisma.$transaction((tx) =>
      queueSms(tx, [
        { kind: 'booking', phone: '+251978004431', message: 'Ticket' },
      ]),
    );
    const queued = await row(items[0].id);
    expect(queued.status).toBe('pending');
    expect(queued.nextAttemptAt!.getTime() - Date.now()).toBeGreaterThan(
      minute,
    );
    expect(await deliverDue(prisma, 100)).toEqual({ claimed: 0, sent: 0 });
    expect(await deliverQueued(prisma, items)).toBe(1);
    expect(mockedSendSMS).toHaveBeenCalledWith(phone, 'Ticket');
    expect(await row(items[0].id)).toMatchObject({
      status: 'sent',
      attempts: 1,
      nextAttemptAt: null,
      lastError: null,
    });
  });

  it('a message is tried 5 times, at +1, +5, +15 and +60 min, then failed', async () => {
    // messages left pending by earlier tests would become due as time moves on
    await prisma.notification.updateMany({
      where: { status: 'pending' },
      data: { status: 'failed', nextAttemptAt: null },
    });
    const id = await dueMessage('0978004432');
    mockedSendSMS.mockImplementation(() => Promise.resolve(false));
    let now = new Date(Date.now() + 1000);
    for (const [attempt, wait] of [
      [1, 1],
      [2, 5],
      [3, 15],
      [4, 60],
    ]) {
      expect((await deliverDue(prisma, 100, now)).claimed).toBe(1);
      const r = await row(id);
      expect(r).toMatchObject({ status: 'pending', attempts: attempt });
      const delay = r.nextAttemptAt!.getTime() - Date.now();
      expect(delay).toBeGreaterThan(wait * minute - 30_000);
      expect(delay).toBeLessThanOrEqual(wait * minute);
      // not due before then
      expect((await deliverDue(prisma, 100, now)).claimed).toBe(0);
      now = new Date(r.nextAttemptAt!.getTime() + 1000);
    }
    expect((await deliverDue(prisma, 100, now)).claimed).toBe(1);
    expect(await row(id)).toMatchObject({
      status: 'failed',
      attempts: 5,
      nextAttemptAt: null,
      lastError: 'The SMS provider did not accept the message.',
    });
    expect(
      (await deliverDue(prisma, 100, new Date(now.getTime() + 10 * hour)))
        .claimed,
    ).toBe(0);
    expect(mockedSendSMS).toHaveBeenCalledTimes(5);
  });

  it('two schedulers at once send a due message once', async () => {
    const id = await dueMessage('0978004433');
    let release!: () => void;
    mockedSendSMS.mockImplementation(
      () => new Promise((resolve) => (release = () => resolve(true))),
    );
    const first = deliverDue(prisma, 100);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = await deliverDue(prisma, 100);
    release();
    expect([(await first).claimed, second.claimed]).toEqual([1, 0]);
    expect(mockedSendSMS).toHaveBeenCalledTimes(1);
    expect((await row(id)).status).toBe('sent');
  });

  it('codes and passwords: recorded without their text, never retried or resent', async () => {
    mockedSendSMS.mockImplementationOnce(() => Promise.resolve(false));
    expect(
      await sendAndLog(prisma, 'code', '+251978004434', 'Your code is 123456'),
    ).toBe(false);
    expect(
      await sendAndLog(prisma, 'password', '0978004434', 'Your password is x'),
    ).toBe(true);
    const rows = await prisma.notification.findMany({
      where: { phone: '0978004434' },
      select: {
        id: true,
        kind: true,
        message: true,
        status: true,
        nextAttemptAt: true,
      },
      orderBy: { kind: 'asc' },
    });
    expect(
      rows.map((r) => ({
        kind: r.kind,
        message: r.message,
        status: r.status,
        nextAttemptAt: r.nextAttemptAt,
      })),
    ).toEqual([
      { kind: 'code', message: null, status: 'failed', nextAttemptAt: null },
      { kind: 'password', message: null, status: 'sent', nextAttemptAt: null },
    ]);
    expect(await failure(() => notifications.resend(rows[0].id))).toEqual({
      status: 409,
      message:
        'One-time codes and passwords are never resent; the user can ask for a new one.',
    });
    // the auth flows record theirs the same way
    expect(
      await prisma.notification.count({
        where: { kind: { in: ['code', 'password'] }, message: { not: null } },
      }),
    ).toBe(0);
  });

  it('the super admin lists messages and resends a failed one', async () => {
    const id = await dueMessage('0978004435', 'Your ticket');
    mockedSendSMS.mockImplementation(() => Promise.resolve(false));
    for (let i = 0; i < 5; i++) {
      await deliverDue(prisma, 100, new Date(Date.now() + (i + 1) * 2 * hour));
    }
    expect((await row(id)).status).toBe('failed');

    const listed = await notifications.list({
      page: 1,
      limit: 10,
      status: 'failed',
      phone: '+251978004435',
    });
    expect(
      listed.data.map((n) => [n.id, n.kind, n.message, n.attempts]),
    ).toEqual([[id, 'booking', 'Your ticket', 5]]);

    mockedSendSMS.mockImplementation(() => Promise.resolve(true));
    expect(
      await notifications.resend(id, {
        userId: ids.admin,
        role: 'SUPER_ADMIN',
      }),
    ).toMatchObject({
      id,
      status: 'sent',
      attempts: 1,
    });
    // F51: the resend is in the audit log.
    expect(
      await prisma.auditLog.findMany({
        where: { action: 'notification.resent', entityId: id },
        select: { actorId: true, actorRole: true, entityType: true },
      }),
    ).toEqual([
      {
        actorId: ids.admin,
        actorRole: 'SUPER_ADMIN',
        entityType: 'notification',
      },
    ]);
    expect(await failure(() => notifications.resend(id))).toEqual({
      status: 409,
      message: 'Only a failed message can be resent.',
    });
    expect(await failure(() => notifications.resend(randomUUID()))).toEqual({
      status: 404,
      message: 'Message not found.',
    });
  });

  it('broadcast audiences: one message per mobile number, due at once', async () => {
    const phonesOf = async (broadcastId: string) =>
      (
        await prisma.notification.findMany({
          where: { broadcastId },
          select: { phone: true, status: true, kind: true, message: true },
        })
      )
        .map((n) => {
          expect(n).toMatchObject({
            status: 'pending',
            kind: 'broadcast',
            message: 'Notice',
          });
          return n.phone;
        })
        .sort();

    // paid seats of the trip: own phone, else the contact; once per number
    const tripCast = await notifications.broadcast(ids.admin, {
      segment: 'trip_passengers',
      tripId: trip,
      message: '  Notice ',
    });
    expect(tripCast).toMatchObject({
      segment: 'trip_passengers',
      tripId: trip,
      recipientCount: 2,
    });
    expect(await phonesOf(tripCast.id)).toEqual(['0978004401', '0978004411']);

    // the contacts of paid bookings, optionally by departure day
    const all = await notifications.broadcast(ids.admin, {
      segment: 'company_customers',
      companyId: company,
      message: 'Notice',
    });
    expect(await phonesOf(all.id)).toEqual(['0978004401', '0978004404']);
    const soon = ethiopianDayOf(new Date(Date.now() + 48 * hour));
    const dated = await notifications.broadcast(ids.admin, {
      segment: 'company_customers',
      companyId: company,
      from: soon,
      to: soon,
      message: 'Notice',
    });
    expect(dated).toMatchObject({
      fromDate: soon,
      toDate: soon,
      recipientCount: 1,
    });
    expect(await phonesOf(dated.id)).toEqual(['0978004401']);

    // enabled staff of the company
    const staffCast = await notifications.broadcast(ids.admin, {
      segment: 'company_staff',
      companyId: company,
      message: 'Notice',
    });
    expect(await phonesOf(staffCast.id)).toEqual(['0978004420', '0978004421']);

    // every enabled passenger account
    const passengers = await prisma.user.findMany({
      where: { enabled: true, realm: { in: ['PASSANGER', 'PROXY_BOOKER'] } },
      select: { phone: true },
    });
    const everyone = await notifications.broadcast(ids.admin, {
      segment: 'all_passengers',
      message: 'Notice',
    });
    expect(everyone.recipientCount).toBe(
      new Set(passengers.map((p) => normalizeEthiopianPhone(p.phone))).size,
    );
    expect(everyone.recipientCount).toBeGreaterThan(0);

    // the scheduler sends them
    const sent = await deliverDue(prisma, 1000);
    expect(sent.sent).toBeGreaterThanOrEqual(7);
    const list = await notifications.listBroadcasts({ page: 1, limit: 2 });
    expect(list.meta.totalItems).toBe(5);
    expect(list.data[0]).toMatchObject({
      id: everyone.id,
      createdById: ids.admin,
      sent: everyone.recipientCount,
      pending: 0,
      failed: 0,
    });
  });

  it('broadcast: missing or unknown targets, bad dates, nobody to send to', async () => {
    const send = (dto: Partial<CreateBroadcastDto>) =>
      failure(() =>
        notifications.broadcast(ids.admin, {
          message: 'Notice',
          ...dto,
        } as CreateBroadcastDto),
      );
    expect(await send({ segment: 'trip_passengers' })).toEqual({
      status: 400,
      message: 'tripId is required for trip_passengers.',
    });
    expect(
      await send({ segment: 'trip_passengers', tripId: randomUUID() }),
    ).toEqual({
      status: 404,
      message: 'Trip not found.',
    });
    expect(await send({ segment: 'company_customers' })).toEqual({
      status: 400,
      message: 'companyId is required for company_customers.',
    });
    expect(
      await send({ segment: 'company_staff', companyId: randomUUID() }),
    ).toEqual({
      status: 404,
      message: 'Transport company not found.',
    });
    expect(
      await send({
        segment: 'company_customers',
        companyId: company,
        from: '2026-02-30',
      }),
    ).toEqual({ status: 400, message: 'from and to must be real dates.' });
    expect(
      await send({
        segment: 'company_customers',
        companyId: company,
        from: '2026-12-31',
        to: '2026-12-01',
      }),
    ).toEqual({ status: 400, message: 'from must not be after to.' });
    expect(
      await send({
        segment: 'company_customers',
        companyId: company,
        from: '2020-01-01',
        to: '2020-01-02',
      }),
    ).toEqual({ status: 400, message: 'No one to send to.' });
    expect(await send({ segment: 'all_passengers', message: '   ' })).toEqual({
      status: 400,
      message: 'message must not be empty.',
    });
    const problems = async (dto: object) =>
      (await validate(plainToInstance(CreateBroadcastDto, dto))).map(
        (e) => e.property,
      );
    expect(
      await problems({
        segment: 'everyone',
        message: 'x'.repeat(460),
        tripId: 'x',
      }),
    ).toEqual(['segment', 'message', 'tripId']);
  });

  it('the routes require the SYSTEM realm and the SUPER_ADMIN role', () => {
    expect(new Reflector().get(ACCESS_KEY, NotificationController)).toEqual({
      realms: ['SYSTEM'],
      roles: ['SUPER_ADMIN'],
      mode: 'AND',
    });
  });
});

describe('F45: rating prompts on trip completion; ratings, replies and hiding (FR17, RR01–RR05, TC08)', () => {
  const hour = 3_600_000;
  const trip = randomUUID();
  const companyAdmin1 = randomUUID();
  const companyAdmin2 = randomUUID();
  const driver = {
    userId: ids.userDriver,
    role: 'DRIVER',
    realm: 'TRANSPORT_COMPANY',
    companyId: ids.company1,
  };
  let boarding: BoardingService;
  let ratings: RatingService;
  let refs = 0;
  const codes: Record<string, string> = {};

  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  const dto = async <T extends object>(cls: new () => T, body: object) => {
    const value = plainToInstance(cls, body);
    const errors = await validate(value);
    return { value, errors: errors.map((e) => e.property) };
  };
  const booking = async (
    type: 'self' | 'proxy',
    status: string,
    contactPhone: string,
    seats: {
      seat: string;
      name: string;
      phone: string | null;
      boarded?: boolean;
      cancelled?: boolean;
    }[],
  ) => {
    const id = randomUUID();
    const ref = `BT-F45${String(++refs).padStart(5, '0')}`;
    await prisma.$executeRaw`
      INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee",
                            "totalAmount", "bookingReference", "contactPhone", "contactName")
      VALUES (${id}::uuid, ${trip}::uuid, ${status}::bookings_status_enum,
              ${type}::bookings_bookingtype_enum, 500, 0, 500, ${ref}, ${contactPhone}, 'F45 Contact')`;
    for (const s of seats) {
      const seatId = randomUUID();
      const passengerId = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO trip_seats (id, "tripId", "seatNumber", status, "bookingId")
        VALUES (${seatId}::uuid, ${trip}::uuid, ${s.seat},
                ${s.cancelled || status === 'cancelled' ? 'AVAILABLE' : 'BOOKED'}::trip_seats_status_enum,
                ${s.cancelled || status === 'cancelled' ? null : id}::uuid)`;
      await prisma.$executeRaw`
        INSERT INTO passengers (id, "fullName", "phoneNumber") VALUES (${passengerId}::uuid, ${s.name}, ${s.phone})`;
      await prisma.$executeRaw`
        INSERT INTO booking_passengers ("bookingId", "passengerId", "tripSeatId", "tripId",
                                        "seatNumber", "totalAmount", "isBoarded", "boardedAt",
                                        "cancelledAt")
        VALUES (${id}::uuid, ${passengerId}::uuid, ${seatId}::uuid, ${trip}::uuid, ${s.seat}, 500,
                ${s.boarded ?? false}, ${s.boarded ? new Date() : null},
                ${s.cancelled ? new Date() : null})`;
    }
    return id;
  };
  const bookings: Record<string, string> = {};

  beforeAll(async () => {
    boarding = new BoardingService(prisma, redis as unknown as Redis);
    ratings = new RatingService(prisma);
    const dep = new Date(Date.now() - hour);
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${trip}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
              ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 10, 3, 7,
              'scheduled', ${dep}, ${new Date(dep.getTime() + 6 * hour)}, ${day(5)}, ${day(5)})`;
    await prisma.user.createMany({
      data: [
        [companyAdmin1, '0978004591', ids.company1],
        [companyAdmin2, '0978004592', ids.company2],
      ].map(([id, phone, companyId]) => ({
        id,
        firstName: 'F45',
        lastName: 'Admin',
        phone,
        role: 'COMPANY_ADMIN' as const,
        realm: 'TRANSPORT_COMPANY' as const,
        companyId,
      })),
    });
    // self: the passenger's own phone
    bookings.own = await booking('self', 'confirmed', '0978004501', [
      {
        seat: '1',
        name: 'Rahel Self Traveller',
        phone: '0978004511',
        boarded: true,
      },
    ]);
    // self without a passenger phone: the contact travelled
    bookings.contact = await booking('self', 'confirmed', '0978004502', [
      { seat: '2', name: 'Kebede Contact', phone: null, boarded: true },
    ]);
    // proxy: the proxy booker (contact) is never asked
    bookings.proxy = await booking('proxy', 'confirmed', '0978004503', [
      {
        seat: '3',
        name: 'Paul Proxied',
        phone: '+251978004513',
        boarded: true,
      },
      { seat: '4', name: 'No Phone', phone: null, boarded: true },
      { seat: '5', name: 'Same Phone', phone: '0978004513', boarded: true }, // BR09
      { seat: '6', name: 'Not Boarded', phone: '0978004516' },
      {
        seat: '7',
        name: 'Cancelled',
        phone: '0978004517',
        boarded: true,
        cancelled: true,
      },
    ]);
    await booking('proxy', 'cancelled', '0978004504', [
      { seat: '8', name: 'Gone', phone: '0978004518' },
    ]);
  });

  afterAll(() => {
    delete process.env.RATING_URL;
  });

  it('completing the trip asks each boarded passenger once, by SMS; a proxy booker is never asked', async () => {
    delete process.env.RATING_URL;
    mockedSendSMS.mockClear();
    await boarding.departTrip(driver, trip);
    const done = await boarding.completeTrip(driver, trip);
    expect(done).toMatchObject({ boarded: 5, notBoarded: 1, ratingPrompts: 3 });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const requests = await prisma.ratingRequest.findMany({
      where: { tripId: trip },
      orderBy: { phone: 'asc' },
    });
    expect(
      requests.map((r) => [r.phone, r.passengerName, r.bookingId, r.companyId]),
    ).toEqual([
      ['0978004502', 'Kebede Contact', bookings.contact, ids.company1],
      ['0978004511', 'Rahel Self Traveller', bookings.own, ids.company1],
      ['0978004513', 'Paul Proxied', bookings.proxy, ids.company1],
    ]);
    for (const r of requests) {
      expect(r.code).toMatch(/^[2-9A-HJKMNP-Z]{8}$/);
      const ttl = r.expiresAt.getTime() - Date.now();
      expect(ttl).toBeGreaterThan(7 * 24 * hour - 60_000);
      expect(ttl).toBeLessThanOrEqual(7 * 24 * hour);
      codes[r.phone] = r.code;
    }

    const sms = await prisma.notification.findMany({
      where: { tripId: trip, kind: 'rating' },
      orderBy: { phone: 'asc' },
    });
    expect(sms.map((n) => [n.phone, n.status, n.bookingId])).toEqual([
      ['0978004502', 'sent', bookings.contact],
      ['0978004511', 'sent', bookings.own],
      ['0978004513', 'sent', bookings.proxy],
    ]);
    expect(sms[1].message).toBe(
      `Thank you for travelling with Selam Bus, Addis Ababa -> Adama. Rate your trip from 1 to 5 with code ${codes['0978004511']} (valid 7 days).`,
    );
    expect(mockedSendSMS.mock.calls.map((c) => c[0]).sort()).toEqual([
      '0978004502',
      '0978004511',
      '0978004513',
    ]);
    expect(mockedSendSMS.mock.calls.map((c) => c[0])).not.toContain(
      '0978004503',
    );
  });

  it('with RATING_URL the SMS links to the rating page; a bad value is ignored', () => {
    const trip = { company: 'Selam Bus', origin: 'A', destination: 'B' };
    process.env.RATING_URL = 'https://web.test/rate?src=sms';
    expect(ratingPromptMessage(trip, 'ABCD2345', ratingPageUrl())).toBe(
      'Thank you for travelling with Selam Bus, A -> B. Rate your trip from 1 to 5: https://web.test/rate?src=sms&code=ABCD2345',
    );
    process.env.RATING_URL = 'ftp://web.test/rate';
    expect(ratingPageUrl()).toBeNull();
    process.env.RATING_URL = 'not a url';
    expect(ratingPageUrl()).toBeNull();
    delete process.env.RATING_URL;
  });

  it('the code shows its trip; a passenger rates once (1 to 5), within 7 days', async () => {
    const code = codes['0978004511'];
    expect(await ratings.getRequest(` ${code.toLowerCase()} `)).toMatchObject({
      code,
      passengerName: 'Rahel',
      company: 'Selam Bus',
      origin: 'Addis Ababa',
      destination: 'Adama',
      expired: false,
      rated: false,
    });
    for (const bad of [{ rating: 0 }, { rating: 6 }, { rating: 4.5 }, {}]) {
      expect((await dto(SubmitRatingDto, bad)).errors).toEqual(['rating']);
    }
    expect(
      (await dto(SubmitRatingDto, { rating: 5, comment: 'x'.repeat(501) }))
        .errors,
    ).toEqual(['comment']);
    const body = await dto(SubmitRatingDto, {
      rating: '5',
      comment: '  Clean bus, on time.  ',
    });
    expect(body.errors).toEqual([]);

    const review = await ratings.submit(code, body.value);
    expect(review).toMatchObject({
      rating: 5,
      comment: 'Clean bus, on time.',
      passengerName: 'Rahel',
      verified: true,
      response: null,
    });
    expect(review).not.toHaveProperty('passengerPhone');
    const stored = await prisma.companyRating.findUniqueOrThrow({
      where: { id: review.id },
    });
    expect(stored).toMatchObject({
      companyId: ids.company1,
      bookingId: bookings.own,
      passengerPhone: '0978004511',
      passengerName: 'Rahel Self Traveller',
    });
    expect((await ratings.getRequest(code)).rated).toBe(true);

    expect(await failure(() => ratings.submit(code, body.value))).toEqual({
      status: 409,
      message: 'This trip has already been rated with this code.',
    });
    expect(await failure(() => ratings.submit('NOPE2345', body.value))).toEqual(
      { status: 404, message: 'Rating code not found.' },
    );
    expect(await failure(() => ratings.getRequest('no-such/code'))).toEqual({
      status: 404,
      message: 'Rating code not found.',
    });

    const late = codes['0978004502'];
    await prisma.ratingRequest.update({
      where: { code: late },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await ratings.getRequest(late)).expired).toBe(true);
    expect(
      await failure(() =>
        ratings.submit(late, { rating: 3 } as SubmitRatingDto),
      ),
    ).toEqual({ status: 410, message: 'This rating code has expired.' });
  });

  it('two submissions of one code at once: one rating, the other is refused', async () => {
    const code = codes['0978004513'];
    const results = await Promise.allSettled([
      ratings.submit(code, { rating: 2 } as SubmitRatingDto),
      ratings.submit(code, { rating: 2 } as SubmitRatingDto),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    const rejected = results.find((r) => r.status === 'rejected')!;
    expect((rejected.reason as { status?: number }).status).toBe(409);
    expect(
      await prisma.companyRating.count({
        where: { passengerPhone: '0978004513' },
      }),
    ).toBe(1);
  });

  it('reviews are public with the average; the company replies to its own only', async () => {
    const page = await ratings.listPublic(ids.company1, { page: 1, limit: 10 });
    expect(page.company).toEqual({ id: ids.company1, name: 'Selam Bus' });
    expect(page.summary).toEqual({
      average: 3.5,
      count: 2,
      stars: { '1': 0, '2': 1, '3': 0, '4': 0, '5': 1 },
    });
    expect(page.data.map((r) => [r.rating, r.passengerName])).toEqual(
      expect.arrayContaining([
        [5, 'Rahel'],
        [2, 'Paul'],
      ]) as unknown as [number, string][],
    );
    expect(JSON.stringify(page)).not.toContain('0978004511');
    expect(
      (
        await ratings.listPublic(ids.company1, {
          page: 1,
          limit: 10,
          rating: 5,
        })
      ).data.length,
    ).toBe(1);
    expect(
      await failure(() =>
        ratings.listPublic(randomUUID(), { page: 1, limit: 10 }),
      ),
    ).toEqual({ status: 404, message: 'Transport company not found.' });

    const five = page.data.find((r) => r.rating === 5)!;
    const reply = await dto(RespondToRatingDto, {
      response: '  Thank you, Rahel!  ',
    });
    expect(reply.errors).toEqual([]);
    expect((await dto(RespondToRatingDto, { response: '   ' })).errors).toEqual(
      ['response'],
    );
    expect(
      await failure(() =>
        ratings.respond(ids.company2, companyAdmin2, five.id, reply.value),
      ),
    ).toEqual({ status: 404, message: 'Review not found.' });
    const answered = await ratings.respond(
      ids.company1,
      companyAdmin1,
      five.id,
      reply.value,
    );
    expect(answered).toMatchObject({
      response: 'Thank you, Rahel!',
      passengerName: 'Rahel Self Traveller',
      trip: { id: trip, origin: 'Addis Ababa', destination: 'Adama' },
      hidden: false,
    });
    expect(answered.respondedAt).toBeInstanceOf(Date);
    expect(
      (await prisma.companyRating.findUniqueOrThrow({ where: { id: five.id } }))
        .respondedById,
    ).toBe(companyAdmin1);
    const mine = await ratings.listForCompany(ids.company1, {
      page: 1,
      limit: 10,
      search: 'clean',
    });
    expect(mine.data.map((r) => r.id)).toEqual([five.id]);
    expect(
      (await ratings.listForCompany(ids.company2, { page: 1, limit: 10 })).data,
    ).toEqual([]);
  });

  it('the super admin hides an abusive review: not shown, not counted; unhide restores it', async () => {
    const two = await prisma.companyRating.findFirstOrThrow({
      where: { companyId: ids.company1, rating: 2 },
    });
    const hidden = await ratings.hide(ids.admin, two.id, {
      reason: 'Abusive language',
    });
    expect(hidden).toMatchObject({
      hidden: true,
      hiddenReason: 'Abusive language',
      passengerPhone: '0978004513',
      company: { id: ids.company1, name: 'Selam Bus' },
    });
    const pub = await ratings.listPublic(ids.company1, { page: 1, limit: 10 });
    expect(pub.data.map((r) => r.id)).not.toContain(two.id);
    expect(pub.summary).toMatchObject({ average: 5, count: 1 });
    const own = await ratings.listForCompany(ids.company1, {
      page: 1,
      limit: 10,
      hidden: true,
    });
    expect(own.data.map((r) => [r.id, r.hidden, r.hiddenReason])).toEqual([
      [two.id, true, 'Abusive language'],
    ]);
    expect(
      (
        await ratings.listAll({
          page: 1,
          limit: 10,
          companyId: ids.company1,
          hidden: false,
        })
      ).data.map((r) => r.rating),
    ).toEqual([5]);
    expect(
      await failure(() =>
        ratings.listAll({ page: 1, limit: 10, companyId: 'nope' }),
      ),
    ).toEqual({ status: 400, message: 'companyId must be a UUID.' });
    expect(
      await failure(() =>
        ratings.hide(ids.admin, randomUUID(), { reason: 'x' }),
      ),
    ).toEqual({ status: 404, message: 'Review not found.' });

    expect(
      await ratings.unhide(two.id, { userId: ids.admin, role: 'SUPER_ADMIN' }),
    ).toMatchObject({
      hidden: false,
      hiddenReason: null,
    });
    // F51: hiding and showing again are both in the audit log.
    expect(
      await prisma.auditLog.findMany({
        where: { entityId: two.id },
        orderBy: { createdAt: 'asc' },
        select: { action: true, actorId: true, companyId: true },
      }),
    ).toEqual([
      { action: 'rating.hidden', actorId: ids.admin, companyId: ids.company1 },
      {
        action: 'rating.unhidden',
        actorId: ids.admin,
        companyId: ids.company1,
      },
    ]);
    expect(
      (await ratings.listPublic(ids.company1, { page: 1, limit: 10 })).summary,
    ).toMatchObject({ average: 3.5, count: 2 });
  });

  it('the database keeps ratings within 1–5 and replies and hiding complete', async () => {
    const insert = (rating: number) =>
      prisma.$executeRaw`
        INSERT INTO company_ratings (rating, "passengerPhone", "companyId")
        VALUES (${rating}, '0978004599', ${ids.company1}::uuid)`;
    for (const rating of [0, 6]) {
      expect(JSON.stringify(await errorOf(() => insert(rating)))).toContain(
        'CHK_company_ratings_rating',
      );
    }
    const any = await prisma.companyRating.findFirstOrThrow({
      where: { companyId: ids.company1, response: { not: null } },
    });
    expect(
      JSON.stringify(
        await errorOf(
          () =>
            prisma.$executeRaw`UPDATE company_ratings SET "respondedAt" = NULL WHERE id = ${any.id}::uuid AND response IS NOT NULL`,
        ),
      ),
    ).toContain('CHK_company_ratings_response');
    expect(
      JSON.stringify(
        await errorOf(
          () =>
            prisma.$executeRaw`UPDATE company_ratings SET "hiddenAt" = now() WHERE id = ${any.id}::uuid`,
        ),
      ),
    ).toContain('CHK_company_ratings_hidden');
  });

  it('reviews by code and per company are public; replies are for company admins, hiding for the super admin', () => {
    const access = (method: keyof RatingController) =>
      new Reflector().get<unknown>(
        ACCESS_KEY,
        RatingController.prototype[method] as () => unknown,
      );
    for (const open of ['getRequest', 'submit', 'listPublic'] as const) {
      expect(access(open)).toBeUndefined();
    }
    for (const company of ['listForCompany', 'respond'] as const) {
      expect(access(company)).toEqual({
        realms: ['TRANSPORT_COMPANY'],
        roles: ['COMPANY_ADMIN'],
        mode: 'AND',
      });
    }
    for (const admin of ['listAll', 'hide', 'unhide'] as const) {
      expect(access(admin)).toEqual({
        realms: ['SYSTEM'],
        roles: ['SUPER_ADMIN'],
        mode: 'AND',
      });
    }
  });
});

describe('F47: company bookings, revenue reports, platform analytics and transactions (TC03, TC04, TC07, AD03–AD05)', () => {
  const company = randomUUID();
  const other = randomUUID();
  const tripA = randomUUID(); // Addis Ababa -> Adama
  const tripB = randomUUID(); // Adama -> Addis Ababa
  const tripOther = randomUUID();
  const seller = randomUUID();
  const ref: Record<string, string> = {};
  let reports: ReportService;
  let refs = 0;

  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  /** A paid (or pending) booking written directly, with seats and a payment. */
  const booking = async (b: {
    key: string;
    tripId: string;
    type: 'self' | 'proxy';
    status: string;
    paidAt: string | null; // Ethiopian time, YYYY-MM-DDTHH:MM
    seats: { name: string; total: number; fee: number }[];
    commission: number | null;
    method?: 'telebirr' | 'cash';
    soldBy?: string;
    contactPhone: string;
  }) => {
    const id = randomUUID();
    const reference = `BT-F47${String(++refs).padStart(5, '0')}`;
    ref[b.key] = reference;
    const paid = b.paidAt ? new Date(`${b.paidAt}:00+03:00`) : null;
    const created = paid ?? new Date('2026-12-03T09:00:00+03:00');
    const fare = b.seats.reduce((n, s) => n + s.total - s.fee, 0);
    const fee = b.seats.reduce((n, s) => n + s.fee, 0);
    await prisma.$executeRaw`
      INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount",
                            "bookingReference", "contactPhone", "contactName", "paymentTime",
                            "commissionAmount", "bookerId", "createdById", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${b.tripId}::uuid, ${b.status}::bookings_status_enum,
              ${b.type}::bookings_bookingtype_enum, ${fare}, ${fee}, ${fare + fee}, ${reference},
              ${b.contactPhone}, 'F47 Contact', ${paid}, ${b.commission},
              ${b.soldBy ? null : ids.contactUser}::uuid, ${b.soldBy ?? null}::uuid, ${created}, ${created})`;
    let n = 0;
    for (const s of b.seats) {
      const seatId = randomUUID();
      const passengerId = randomUUID();
      const seatNumber = `${refs}${++n}`;
      await prisma.$executeRaw`
        INSERT INTO trip_seats (id, "tripId", "seatNumber", status, "bookingId")
        VALUES (${seatId}::uuid, ${b.tripId}::uuid, ${seatNumber}, 'BOOKED', ${id}::uuid)`;
      await prisma.$executeRaw`
        INSERT INTO passengers (id, "fullName", "phoneNumber") VALUES (${passengerId}::uuid, ${s.name}, '0978004799')`;
      await prisma.$executeRaw`
        INSERT INTO booking_passengers ("bookingId", "passengerId", "tripSeatId", "tripId", "seatNumber",
                                        "totalAmount", "platformFee", "ticketNumber")
        VALUES (${id}::uuid, ${passengerId}::uuid, ${seatId}::uuid, ${b.tripId}::uuid, ${seatNumber},
                ${s.total}, ${s.fee}, ${`47${refs}${n}000`.slice(0, 6)})`;
    }
    await prisma.$executeRaw`
      INSERT INTO payments ("transactionReference", "bookingId", "payerId", "companyId", "paymentMethod",
                            status, amount, "platformFee", "netAmount", "paymentInitiatedAt",
                            "paymentCompletedAt")
      VALUES (${`TX-${reference}`}, ${id}::uuid, ${ids.contactUser}, ${company},
              ${b.method ?? 'telebirr'}::payments_paymentmethod_enum,
              ${paid ? 'completed' : 'pending'}::payments_status_enum, ${fare + fee}, ${fee}, ${fare},
              ${created}, ${paid})`;
    return id;
  };
  const refund = async (
    bookingId: string,
    at: string,
    amount: number,
    feeRefunded: number,
    status: string,
  ) => {
    await prisma.$executeRaw`
      INSERT INTO refunds ("refundReference", "bookingId", "requestedById", reason, "originalAmount",
                           "refundAmount", "platformFeeRefunded", status, "createdAt", "updatedAt")
      VALUES (${`RF-F47-${++refs}`}, ${bookingId}::uuid, ${ids.admin}::uuid, 'cancellation', 1040,
              ${amount}, ${feeRefunded}, ${status}::refunds_status_enum,
              ${new Date(`${at}:00+03:00`)}, ${new Date(`${at}:00+03:00`)})`;
  };
  const seat = (name: string, total = 520, fee = 20) => ({ name, total, fee });

  beforeAll(async () => {
    reports = new ReportService(prisma);
    for (const [id, name, lic] of [
      [company, 'F47 Bus', 'LIC-F47'],
      [other, 'F47 Other', 'LIC-F47B'],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                         status, "commissionValue", "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${lic}, ${name}, '0911114747', 'Addis Ababa', 'Addis Ababa',
                'ACTIVE', 7.5, ${day(1)}, ${day(1)})`;
    }
    for (const [id, companyId, from, to] of [
      [tripA, company, ids.cityAddis, ids.cityAdama],
      [tripB, company, ids.cityAdama, ids.cityAddis],
      [tripOther, other, ids.cityAddis, ids.cityAdama],
    ]) {
      const fleet = await fleetOf(companyId);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${companyId}::uuid, ${fleet.route}::uuid, ${fleet.bus}::uuid,
                ${fleet.driver}::uuid, ${from}::uuid, ${ids.terminalAddis}::uuid,
                ${to}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 40, 30, 10,
                'scheduled', ${new Date('2026-12-20T08:00:00+03:00')},
                ${new Date('2026-12-20T14:00:00+03:00')}, ${day(5)}, ${day(5)})`;
    }
    await prisma.user.create({
      data: {
        id: seller,
        firstName: 'Sara',
        lastName: 'Seller',
        phone: '0978004790',
        role: 'SALES',
        realm: 'TRANSPORT_COMPANY',
        companyId: company,
      },
    });
    // Tuesday 1 Dec: a self booking (2 seats) and a proxy booking (3 seats) late in the Ethiopian day
    await booking({
      key: 'self1',
      tripId: tripA,
      type: 'self',
      status: 'confirmed',
      paidAt: '2026-12-01T10:00',
      seats: [seat('Abebe Kebede'), seat('Almaz Kebede')],
      commission: 75,
      contactPhone: '0978004701',
    });
    await booking({
      key: 'proxy1',
      tripId: tripA,
      type: 'proxy',
      status: 'confirmed',
      paidAt: '2026-12-01T23:30',
      seats: [seat('P One'), seat('P Two'), seat('P Three')],
      commission: 112.5,
      contactPhone: '0978004702',
    });
    // 00:30 on 2 Dec in Ethiopia is still 1 Dec in UTC: counted on 2 Dec. A cash counter sale.
    await booking({
      key: 'cash',
      tripId: tripB,
      type: 'self',
      status: 'confirmed',
      paidAt: '2026-12-02T00:30',
      seats: [seat('Cash Rider', 500, 0)],
      commission: 0,
      method: 'cash',
      soldBy: seller,
      contactPhone: '0978004703',
    });
    // Tuesday 8 Dec (next week): paid, cancelled on 9 Dec with 800 fare + 20 fee refunded
    const cancelled = await booking({
      key: 'proxy2',
      tripId: tripB,
      type: 'proxy',
      status: 'cancelled',
      paidAt: '2026-12-08T09:00',
      seats: [seat('Q One'), seat('Q Two')],
      commission: 75,
      contactPhone: '0978004704',
    });
    await refund(cancelled, '2026-12-09T12:00', 820, 20, 'pending');
    // a rejected refund does not count
    await refund(cancelled, '2026-12-09T13:00', 100, 0, 'rejected');
    // never paid: not revenue, but counted by status
    await booking({
      key: 'pending',
      tripId: tripA,
      type: 'self',
      status: 'pending',
      paidAt: null,
      seats: [seat('Waiting')],
      commission: null,
      contactPhone: '0978004705',
    });
    // another company's booking on 1 Dec
    await booking({
      key: 'other',
      tripId: tripOther,
      type: 'self',
      status: 'confirmed',
      paidAt: '2026-12-01T12:00',
      seats: [seat('Other Co')],
      commission: 37.5,
      contactPhone: '0978004706',
    });
  });

  it('daily revenue: by the Ethiopian day paid, net of refunds on the day refunded', async () => {
    const report = await reports.revenue(
      company,
      { from: '2026-12-01', to: '2026-12-09' },
      false,
    );
    expect(report).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-09',
      period: 'day',
    });
    expect(report.series).toHaveLength(9);
    const byDay = Object.fromEntries(report.series.map((s) => [s.period, s]));
    expect(byDay['2026-12-01']).toEqual({
      period: '2026-12-01',
      from: '2026-12-01',
      to: '2026-12-01',
      bookings: 2,
      tickets: 5,
      fare: '2500.00',
      refunds: 0,
      refundedFare: '0.00',
      netFare: '2500.00',
      commission: '187.50',
      companyShare: '2312.50',
      byPayment: {
        cash: { tickets: 0, fare: '0.00' },
        online: { tickets: 5, fare: '2500.00' },
      },
    });
    expect(byDay['2026-12-02']).toMatchObject({
      bookings: 1,
      fare: '500.00',
      byPayment: { cash: { tickets: 1, fare: '500.00' } },
    });
    expect(byDay['2026-12-03']).toMatchObject({ bookings: 0, fare: '0.00' });
    expect(byDay['2026-12-09']).toMatchObject({
      bookings: 0,
      refunds: 1,
      refundedFare: '800.00',
      netFare: '-800.00',
      companyShare: '-800.00',
    });
    expect(report.totals).toEqual({
      bookings: 4,
      tickets: 8,
      fare: '4000.00',
      refunds: 1,
      refundedFare: '800.00',
      netFare: '3200.00',
      commission: '262.50',
      companyShare: '2937.50',
      byPayment: {
        cash: { tickets: 1, fare: '500.00' },
        online: { tickets: 7, fare: '3500.00' },
      },
    });
    expect(report.totals).not.toHaveProperty('serviceFee');
  });

  it('weekly (from Monday) and monthly totals; ranges are checked', async () => {
    const weekly = await reports.revenue(
      company,
      { from: '2026-12-01', to: '2026-12-09', period: 'week' },
      false,
    );
    expect(
      weekly.series.map((s) => [s.period, s.from, s.to, s.fare, s.netFare]),
    ).toEqual([
      ['2026-11-30', '2026-12-01', '2026-12-06', '3000.00', '3000.00'],
      ['2026-12-07', '2026-12-07', '2026-12-09', '1000.00', '200.00'],
    ]);
    const monthly = await reports.revenue(
      company,
      { from: '2026-11-15', to: '2027-01-10', period: 'month' },
      false,
    );
    expect(monthly.series.map((s) => [s.period, s.netFare])).toEqual([
      ['2026-11', '0.00'],
      ['2026-12', '3200.00'],
      ['2027-01', '0.00'],
    ]);

    expect(
      await failure(() =>
        reports.revenue(
          company,
          { from: '2026-01-01', to: '2027-01-02' },
          false,
        ),
      ),
    ).toEqual({
      status: 400,
      message:
        'The report covers at most 366 days; choose a shorter range or a longer period.',
    });
    expect(
      await failure(() =>
        reports.revenue(
          company,
          { from: '2026-12-09', to: '2026-12-01' },
          false,
        ),
      ),
    ).toEqual({ status: 400, message: 'from must not be after to.' });
    expect(
      await failure(() =>
        reports.revenue(company, { from: '2026-02-30' }, false),
      ),
    ).toEqual({ status: 400, message: 'from and to must be real dates.' });
    // default: the last 30 Ethiopian days
    const recent = await reports.revenue(company, {}, false);
    expect(recent.series).toHaveLength(30);
    expect(recent.to).toBe(ethiopianDayOf(new Date()));
  });

  it('the platform sees the service fee and its share, for one company or all', async () => {
    const one = await reports.revenue(
      company,
      { from: '2026-12-01', to: '2026-12-09', period: 'month' },
      true,
    );
    expect(one.totals).toMatchObject({
      fare: '4000.00',
      serviceFee: '120.00', // 140 charged, 20 refunded
      commission: '262.50',
      platformShare: '382.50',
    });
    const all = await reports.revenue(
      null,
      { from: '2026-12-01', to: '2026-12-01' },
      true,
    );
    expect(all.totals.bookings).toBeGreaterThanOrEqual(3);
    expect(Number(all.totals.fare)).toBeGreaterThanOrEqual(3000);
  });

  it('summary: self vs proxy, online vs counter, proxy analytics, popular routes', async () => {
    const summary = await reports.summary(
      company,
      { from: '2026-12-01', to: '2026-12-09' },
      false,
    );
    expect(summary.totals).toMatchObject({ bookings: 4, netFare: '3200.00' });
    expect(summary.byBookingType).toEqual({
      self: { bookings: 2, tickets: 3, fare: '1500.00' },
      proxy: { bookings: 2, tickets: 5, fare: '2500.00' },
    });
    expect(summary.byChannel).toEqual({
      online: { bookings: 3, tickets: 7, fare: '3500.00' },
      counter: { bookings: 1, tickets: 1, fare: '500.00' },
    });
    expect(summary.proxy).toEqual({
      share: '50.00',
      bookers: 1,
      passengersPerBooking: '2.50',
    });
    expect(summary.popularRoutes).toEqual([
      {
        origin: 'Addis Ababa',
        destination: 'Adama',
        bookings: 2,
        tickets: 5,
        fare: '2500.00',
      },
      {
        origin: 'Adama',
        destination: 'Addis Ababa',
        bookings: 2,
        tickets: 3,
        fare: '1500.00',
      },
    ]);
    expect(summary.bookingsByStatus).toEqual({
      cancelled: 1,
      confirmed: 3,
      pending: 1,
    });
    expect(summary).not.toHaveProperty('topCompanies');

    const platform = await reports.summary(
      null,
      { from: '2026-12-01', to: '2026-12-09' },
      true,
    );
    const names = (platform.topCompanies ?? []).map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['F47 Bus', 'F47 Other']));
    expect(platform.topCompanies?.find((c) => c.id === company)).toEqual({
      id: company,
      name: 'F47 Bus',
      bookings: 4,
      tickets: 8,
      fare: '4000.00',
    });
  });

  it('companies: every company with its buses and the figures of the range', async () => {
    const empty = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "tradeName", "phoneNumber", region,
                                       city, status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${empty}::uuid, 'LIC-F47C', 'F47 Empty', 'Empty Lines', '0911114748', 'Oromia',
              'Adama', 'PENDING', 5, ${day(1)}, ${day(1)})`;
    // a retired bus is not counted; one in maintenance is
    for (const [plate, status] of [
      ['F47-RET', 'retired'],
      ['F47-MNT', 'maintenance'],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                           "createdById", "createdAt", "updatedAt")
        VALUES (${randomUUID()}::uuid, ${other}::uuid, ${ids.model1}::uuid, ${plate}, ${plate},
                ${status}::buses_status_enum, ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
    }

    const report = await reports.companies({
      from: '2026-12-01',
      to: '2026-12-09',
    });
    expect(report).toMatchObject({ from: '2026-12-01', to: '2026-12-09' });
    const row = (id: string) => report.data.find((c) => c.id === id);
    expect(row(company)).toMatchObject({
      name: 'F47 Bus',
      licenseNumber: 'LIC-F47',
      region: 'Addis Ababa',
      city: 'Addis Ababa',
      status: 'ACTIVE',
      buses: 1,
      bookings: 4,
      tickets: 8,
      netFare: '3200.00', // 4000 paid, 800 fare refunded on 9 Dec
      commission: '262.50',
    });
    expect(row(other)).toMatchObject({
      buses: 2,
      bookings: 1,
      tickets: 1,
      netFare: '500.00',
      commission: '37.50',
    });
    expect(row(empty)).toMatchObject({
      name: 'F47 Empty',
      tradeName: 'Empty Lines',
      status: 'PENDING',
      buses: 0,
      bookings: 0,
      tickets: 0,
      netFare: '0.00',
      commission: '0.00',
    });
    // totals add every company up
    expect(report.totals.companies).toBe(report.data.length);
    expect(report.totals.tickets).toBe(
      report.data.reduce((n, c) => n + c.tickets, 0),
    );
    expect(report.totals.buses).toBe(
      report.data.reduce((n, c) => n + c.buses, 0),
    );
    // ordered by name
    const names = report.data.map((c) => c.name);
    expect(names).toEqual(
      [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );

    // the refund on 9 Dec alone: negative net fare, no bookings
    const ninth = await reports.companies({
      from: '2026-12-09',
      to: '2026-12-09',
    });
    expect(ninth.data.find((c) => c.id === company)).toMatchObject({
      bookings: 0,
      netFare: '-800.00',
      commission: '0.00',
    });
    expect(
      await failure(() =>
        reports.companies({ from: '2026-12-09', to: '2026-12-01' }),
      ),
    ).toEqual({ status: 400, message: 'from must not be after to.' });
  });

  it("company detail: one company's figures, the range before it, its buses and fleet", async () => {
    // the paid bookings are on 1-9 Dec, the trips depart on 20 Dec
    const range = { from: '2026-12-01', to: '2026-12-20' };
    const detail = await reports.companyDetail(company, range);
    const list = await reports.companies(range);
    const row = list.data.find((c) => c.id === company)!;
    expect(detail).toMatchObject({
      companyId: company,
      from: '2026-12-01',
      to: '2026-12-20',
      // the same figures as the companies list
      current: {
        bookings: row.bookings,
        tickets: row.tickets,
        netFare: row.netFare,
        commission: row.commission,
      },
      // the 20 days before
      previous: {
        from: '2026-11-11',
        to: '2026-11-30',
        bookings: 0,
        tickets: 0,
        netFare: '0.00',
        commission: '0.00',
      },
      platformNetFare: list.totals.netFare,
      buses: { total: 1, active: 1, maintenance: 0, inactive: 0 },
    });
    // two trips on one bus, one each way: the tie goes to the first city by name
    expect(detail.fleet).toEqual([
      {
        modelId: ids.model1,
        model: 'Coaster',
        manufacturer: 'Toyota',
        seats: 4,
        units: 1,
        corridor: { origin: 'Adama', destination: 'Addis Ababa', trips: 1 },
      },
    ]);

    // the range before it is the same length, just before
    const later = await reports.companyDetail(company, {
      from: '2026-12-10',
      to: '2026-12-18',
    });
    expect(later.current).toEqual({
      bookings: 0,
      tickets: 0,
      netFare: '0.00',
      commission: '0.00',
    });
    expect(later.previous).toEqual({
      from: '2026-12-01',
      to: '2026-12-09',
      bookings: 4,
      tickets: 8,
      netFare: '3200.00',
      commission: '262.50',
    });
    // no trips departing in the range: no corridor
    expect(later.fleet[0].corridor).toBeNull();

    // the other company: a bus in maintenance counts, a retired one does not
    const second = await reports.companyDetail(other, range);
    expect(second.buses).toEqual({
      total: 2,
      active: 1,
      maintenance: 1,
      inactive: 0,
    });
    expect(second.fleet).toEqual([
      expect.objectContaining({
        units: 2,
        corridor: { origin: 'Addis Ababa', destination: 'Adama', trips: 1 },
      }),
    ]);

    expect(
      await failure(() => reports.companyDetail(randomUUID(), range)),
    ).toEqual({ status: 404, message: 'Transport company not found.' });
    expect(
      await failure(() =>
        reports.companyDetail(company, {
          from: '2026-12-09',
          to: '2026-12-01',
        }),
      ),
    ).toEqual({ status: 400, message: 'from must not be after to.' });
  });

  it("the company's bookings: its own only, with names, seats and the contact phone", async () => {
    const page = await reports.companyBookings(company, { page: 1, limit: 10 });
    expect(page.meta.totalItems).toBe(5);
    expect(page.data.map((b) => b.bookingReference)).not.toContain(ref.other);
    const cash = page.data.find((b) => b.bookingReference === ref.cash)!;
    expect(cash).toMatchObject({
      bookingType: 'self',
      channel: 'counter',
      soldBy: 'Sara Seller',
      contactPhone: '0978004703',
      trip: { origin: 'Adama', destination: 'Addis Ababa' },
      payment: { method: 'cash', status: 'completed' },
      amounts: {
        fare: '500.00',
        serviceFee: '0.00',
        total: '500.00',
        commission: '0.00',
      },
      passengers: [{ name: 'Cash Rider', boarded: false, cancelled: false }],
    });
    expect(cash.passengers[0].ticketNumber).toMatch(/^••••\d{2}$/);
    // passengers' own phones are never listed
    expect(JSON.stringify(page)).not.toContain('0978004799');

    const proxy = await reports.companyBookings(company, {
      page: 1,
      limit: 10,
      bookingType: 'proxy',
    });
    expect(proxy.data.map((b) => b.bookingReference)).toEqual([
      ref.proxy2,
      ref.proxy1,
    ]);
    const filtered = await reports.companyBookings(company, {
      page: 1,
      limit: 10,
      status: 'confirmed',
      from: '2026-12-02',
      to: '2026-12-08',
    });
    expect(filtered.data.map((b) => b.bookingReference)).toEqual([ref.cash]);
    const byPhone = await reports.companyBookings(company, {
      page: 1,
      limit: 10,
      search: '+251978004702',
    });
    expect(byPhone.data.map((b) => b.bookingReference)).toEqual([ref.proxy1]);
    const byRef = await reports.companyBookings(company, {
      page: 1,
      limit: 10,
      search: ref.self1.toLowerCase(),
    });
    expect(byRef.data.map((b) => b.bookingReference)).toEqual([ref.self1]);
    expect(
      (
        await reports.companyBookings(other, {
          page: 1,
          limit: 10,
          tripId: tripA,
        })
      ).data,
    ).toEqual([]);
  });

  it('transactions: payments with their booking, company and refunds', async () => {
    const list = await reports.transactions({
      page: 1,
      limit: 10,
      companyId: company,
    });
    expect(list.meta.totalItems).toBe(5);
    const refunded = list.data.find(
      (t) => t.booking?.bookingReference === ref.proxy2,
    )!;
    expect(refunded).toMatchObject({
      transactionReference: `TX-${ref.proxy2}`,
      method: 'telebirr',
      status: 'completed',
      amount: '1040.00',
      company: { id: company, name: 'F47 Bus' },
      booking: {
        status: 'cancelled',
        commission: '75.00',
        trip: { origin: 'Adama', destination: 'Addis Ababa' },
      },
    });
    expect(refunded.booking?.refunds.map((r) => [r.amount, r.status])).toEqual([
      ['820.00', 'pending'],
      ['100.00', 'rejected'],
    ]);
    expect(
      (
        await reports.transactions({
          page: 1,
          limit: 10,
          companyId: company,
          method: 'cash',
        })
      ).data.map((t) => t.booking?.bookingReference),
    ).toEqual([ref.cash]);
    expect(
      (
        await reports.transactions({
          page: 1,
          limit: 10,
          companyId: company,
          status: 'pending',
        })
      ).data.map((t) => t.booking?.bookingReference),
    ).toEqual([ref.pending]);
    expect(
      (
        await reports.transactions({ page: 1, limit: 10, search: ref.other })
      ).data.map((t) => t.company?.name),
    ).toEqual(['F47 Other']);
    expect(
      await failure(() =>
        reports.transactions({ page: 1, limit: 10, companyId: 'nope' }),
      ),
    ).toEqual({ status: 400, message: 'companyId must be a UUID.' });
  });

  it('company reports are for company admins, platform reports for the super admin', () => {
    const access = (method: keyof ReportController) =>
      new Reflector().get<unknown>(
        ACCESS_KEY,
        ReportController.prototype[method] as () => unknown,
      );
    for (const m of [
      'companyRevenue',
      'companySummary',
      'companyBookings',
    ] as const) {
      expect(access(m)).toEqual({
        realms: ['TRANSPORT_COMPANY'],
        roles: ['COMPANY_ADMIN'],
        mode: 'AND',
      });
    }
    for (const m of [
      'platformRevenue',
      'platformSummary',
      'platformCompanies',
      'platformCompany',
      'transactions',
    ] as const) {
      expect(access(m)).toEqual({
        realms: ['SYSTEM'],
        roles: ['SUPER_ADMIN'],
        mode: 'AND',
      });
    }
  });
});

describe('F48: trip search filters, sort (incl. rating) and paging; the company trip list is paged', () => {
  const day = '2099-06-01';
  const atDay1 = new Date(Date.UTC(2026, 0, 1, 8, 30, 0));
  const rated = randomUUID(); // average 4.5 from 2 reviews
  const lower = randomUUID(); // average 3 (a hidden 5 does not count)
  const none = randomUUID(); // no reviews
  const vipModel = randomUUID();
  const vipBus = randomUUID(); // rated
  const vipBusLower = randomUUID();
  const t = {
    one: randomUUID(), // rated, 06:00-12:00, 600, standard
    two: randomUUID(), // lower, 08:30-13:00, 450, vip
    three: randomUUID(), // none, 05:00-15:00, 500, standard
    four: randomUUID(), // rated, 21:00-23:30, 700, vip
  };
  const search = (over: Record<string, unknown> = {}) =>
    s.searchTrips({
      departureCityId: ids.cityAddis,
      arrivalCityId: ids.cityAdama,
      departureDate: day,
      page: 1,
      limit: 10,
      ...over,
    } as SearchTripsQueryDto);
  const order = async (over: Record<string, unknown> = {}) =>
    (await search(over)).data.map((trip) => trip.id);
  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  const query = async (body: Record<string, unknown>) => {
    const value = plainToInstance(SearchTripsQueryDto, body, {
      enableImplicitConversion: true,
    });
    const errors = (await validate(value, { whitelist: true })).map(
      (e) => e.property,
    );
    return { value, errors };
  };

  beforeAll(async () => {
    for (const [id, name, lic] of [
      [rated, 'F48 Rated', 'LIC-F48A'],
      [lower, 'F48 Lower', 'LIC-F48B'],
      [none, 'F48 New', 'LIC-F48C'],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                         status, "commissionValue", "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${lic}, ${name}, '0911114848', 'Addis Ababa', 'Addis Ababa',
                'ACTIVE', 7.5, ${atDay1}, ${atDay1})`;
    }
    await prisma.$executeRaw`
      INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats", class,
                              "seatLayout", enabled, "createdById", "createdAt", "updatedAt")
      VALUES (${vipModel}::uuid, 'F48 VIP', 'Golden Dragon', 2022, 4, 'vip',
              ${JSON.stringify(layout)}::json, true, ${ids.admin}::uuid, ${atDay1}, ${atDay1})`;
    await prisma.$executeRaw`
      INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                         "seatLayout", "createdById", "createdAt", "updatedAt")
      VALUES (${vipBus}::uuid, ${rated}::uuid, ${vipModel}::uuid, 'F48-VIP', 'V48',
              'active', ${JSON.stringify(layout)}::json, ${ids.admin}::uuid, ${atDay1}, ${atDay1}),
             (${vipBusLower}::uuid, ${lower}::uuid, ${vipModel}::uuid, 'F48-VIP-2', 'V49',
              'active', ${JSON.stringify(layout)}::json, ${ids.admin}::uuid, ${atDay1}, ${atDay1})`;
    for (const [id, companyId, dep, arr, fare, bus] of [
      [t.one, rated, '06:00', '12:00', 600, null],
      [t.two, lower, '08:30', '13:00', 450, vipBusLower],
      [t.three, none, '05:00', '15:00', 500, null],
      [t.four, rated, '21:00', '23:30', 700, vipBus],
    ] as const) {
      const fleet = await fleetOf(companyId);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${companyId}::uuid, ${fleet.route}::uuid, ${bus ?? fleet.bus}::uuid,
                ${fleet.driver}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, ${fare}, ${fare}, 4, 4, 0,
                'scheduled', ${new Date(`${day}T${dep}:00+03:00`)},
                ${new Date(`${day}T${arr}:00+03:00`)}, ${atDay1}, ${atDay1})`;
    }
    for (const [companyId, rating, hidden] of [
      [rated, 4, false],
      [rated, 5, false],
      [lower, 3, false],
      [lower, 5, true],
    ] as const) {
      await prisma.companyRating.create({
        data: {
          companyId,
          rating,
          passengerPhone: '0978004899',
          ...(hidden
            ? {
                hiddenAt: new Date(),
                hiddenById: ids.admin,
                hiddenReason: 'Abusive',
              }
            : {}),
        },
      });
    }
  });

  it('by default: departure order, paged, each company with its rating', async () => {
    const page = await search();
    expect(page.data.map((trip) => trip.id)).toEqual([
      t.three,
      t.one,
      t.two,
      t.four,
    ]);
    expect(page.meta).toMatchObject({
      totalItems: 4,
      page: 1,
      limit: 10,
      totalPages: 1,
    });
    const rating = Object.fromEntries(
      page.data.map((trip) => [trip.id, trip.company?.rating]),
    );
    expect(rating[t.one]).toEqual({ average: 4.5, count: 2 });
    expect(rating[t.two]).toEqual({ average: 3, count: 1 });
    expect(rating[t.three]).toEqual({ average: null, count: 0 });
  });

  it('sorts by seat fare, arrival or rating (highest first; no reviews last)', async () => {
    expect(await order({ sortBy: 'price' })).toEqual([
      t.two,
      t.three,
      t.one,
      t.four,
    ]);
    expect(await order({ sortBy: 'price', sortOrder: 'DESC' })).toEqual([
      t.four,
      t.one,
      t.three,
      t.two,
    ]);
    expect(await order({ sortBy: 'arrival' })).toEqual([
      t.one,
      t.two,
      t.three,
      t.four,
    ]);
    expect(await order({ sortBy: 'departure', sortOrder: 'DESC' })).toEqual([
      t.four,
      t.two,
      t.one,
      t.three,
    ]);
    // ties (the same company) by departure
    expect(await order({ sortBy: 'rating' })).toEqual([
      t.one,
      t.four,
      t.two,
      t.three,
    ]);
    expect(await order({ sortBy: 'rating', sortOrder: 'ASC' })).toEqual([
      t.two,
      t.one,
      t.four,
      t.three,
    ]);
  });

  it('filters by seat fare, departure time (Ethiopian), bus class and company', async () => {
    expect(await order({ minPrice: 500, maxPrice: 650 })).toEqual([
      t.three,
      t.one,
    ]);
    expect(await order({ maxPrice: 450 })).toEqual([t.two]);
    expect(
      await order({ departureFrom: '06:00', departureTo: '08:30' }),
    ).toEqual([t.one, t.two]);
    expect(await order({ departureFrom: '21:00' })).toEqual([t.four]);
    expect(await order({ busClass: ['vip'] })).toEqual([t.two, t.four]);
    expect(await order({ busClass: ['vip', 'standard'] })).toHaveLength(4);
    expect(await order({ companyId: [rated] })).toEqual([t.one, t.four]);
    expect(await order({ companyId: [rated, none], sortBy: 'price' })).toEqual([
      t.three,
      t.one,
      t.four,
    ]);
    expect(
      await failure(() => search({ minPrice: 700, maxPrice: 500 })),
    ).toEqual({
      status: 400,
      message: 'minPrice must not be more than maxPrice.',
    });
    expect(
      await failure(() =>
        search({ departureFrom: '12:00', departureTo: '06:00' }),
      ),
    ).toEqual({
      status: 400,
      message: 'departureFrom must not be after departureTo.',
    });
  });

  it('pages after sorting; no cities is an empty page', async () => {
    const second = await search({ sortBy: 'price', page: 2, limit: 2 });
    expect(second.data.map((trip) => trip.id)).toEqual([t.one, t.four]);
    expect(second.meta).toMatchObject({
      totalItems: 4,
      totalPages: 2,
      hasNextPage: false,
      hasPreviousPage: true,
    });
    expect(await search({ departureCityId: undefined })).toEqual({
      data: [],
      meta: expect.objectContaining({ totalItems: 0 }) as unknown,
    });
  });

  it('the query accepts what the web app sends and rejects bad filters', async () => {
    const sent = await query({
      page: 'NaN',
      limit: 'NaN',
      search: 'undefined',
      departureCityId: ids.cityAddis,
      arrivalCityId: ids.cityAdama,
      departureDate: 'Mon Jun 01 2099 00:00:00 GMT+0300 (East Africa Time)',
    });
    expect(sent.errors).toEqual([]);
    expect(sent.value).toMatchObject({ page: 1, limit: 10 });
    expect((await query({ limit: '500' })).value.limit).toBe(100);
    const parsed = await query({
      sortBy: 'rating',
      sortOrder: 'desc',
      busClass: 'vip,standard',
      companyId: `${rated},${none}`,
      minPrice: '100',
      departureCityId: 'undefined',
    });
    expect(parsed.errors).toEqual([]);
    expect(parsed.value).toMatchObject({
      sortOrder: 'DESC',
      busClass: ['vip', 'standard'],
      companyId: [rated, none],
      minPrice: 100,
    });
    expect(parsed.value.departureCityId).toBeUndefined();
    expect(
      (
        await query({
          sortBy: 'name',
          departureFrom: '25:00',
          busClass: 'gold',
          companyId: 'x',
          minPrice: '-1',
          departureCityId: 'nope',
        })
      ).errors.sort(),
    ).toEqual([
      'busClass',
      'companyId',
      'departureCityId',
      'departureFrom',
      'minPrice',
      'sortBy',
    ]);
  });

  it('the company trip list is paged and searched; the paging is in headers', async () => {
    const trips = new TripService(prisma);
    const first = await trips.findAllTrips({ page: 1, limit: 1 }, rated);
    expect(first.data.map((trip) => trip.id)).toEqual([t.one]);
    expect(first.meta).toMatchObject({ totalItems: 2, totalPages: 2 });
    expect(
      (await trips.findAllTrips({ search: 'f48-vip' }, rated)).data.map(
        (trip) => trip.id,
      ),
    ).toEqual([t.four]);
    expect(
      (await trips.findAllTrips({ search: 'adama' }, rated)).data.map(
        (trip) => trip.id,
      ),
    ).toEqual([t.one, t.four]);
    expect((await trips.findAllTrips({}, undefined)).data).toEqual([]);

    const headers: Record<string, string> = {};
    const res = {
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
    };
    const body = await new TripController(trips, undefined as never).getTrips(
      { companyId: rated } as never,
      { page: 2, limit: 1 } as never,
      res as never,
    );
    expect(Array.isArray(body)).toBe(true);
    expect((body as { id: string }[]).map((trip) => trip.id)).toEqual([t.four]);
    expect(headers).toEqual({
      'X-Total-Count': '2',
      'X-Page': '2',
      'X-Limit': '1',
      'X-Total-Pages': '2',
    });
  });
});

describe('F50: the company admin blocks and unblocks seats (TC05)', () => {
  const hour = 3_600_000;
  const trip = randomUUID();
  const cancelled = randomUUID();
  const departed = randomUUID();
  const admin1 = randomUUID();
  const admin2 = randomUUID();
  const rider = randomUUID();
  const smallBus = randomUUID(); // company1, seats 1 and 2
  const staff = (userId: string, companyId: string) => ({
    userId,
    role: 'COMPANY_ADMIN',
    realm: 'TRANSPORT_COMPANY',
    companyId,
  });
  const adm1 = staff(admin1, ids.company1);
  const adm2 = staff(admin2, ids.company2);
  let t: TripChangesService;
  let orderCount = 0;
  const dto = async <T extends object>(cls: new () => T, value: object) => {
    const instance = plainToInstance(cls, value);
    const errors = await validate(instance);
    return { value: instance, errors: errors.map((e) => e.property) };
  };

  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  const counts = () =>
    prisma.trip.findUniqueOrThrow({
      where: { id: trip },
      select: { totalSeats: true, availableSeats: true, bookedSeats: true },
    });
  const seat = (seatNumber: string) =>
    prisma.tripSeat.findFirst({
      where: { tripId: trip, seatNumber },
      select: {
        status: true,
        blockedAt: true,
        blockedById: true,
        blockReason: true,
      },
    });
  const book = async (seatNumber: string) => {
    const order = `ORD-F50-${++orderCount}`;
    mockedPost.mockImplementationOnce(() =>
      Promise.resolve({ data: { data: { order_id: order } } }),
    );
    return s.createBooking(
      {
        tripId: trip,
        passengers: [
          { fullName: 'Rider F50', phone: '0978005001', seatNumber },
        ],
      } as CreateBookingDTO,
      { userId: rider, realm: 'PASSANGER' },
    );
  };

  beforeAll(async () => {
    t = new TripChangesService(prisma, new SeatInventoryService());
    await prisma.user.createMany({
      data: [
        [
          admin1,
          '0978005011',
          'COMPANY_ADMIN',
          'TRANSPORT_COMPANY',
          ids.company1,
        ],
        [
          admin2,
          '0978005012',
          'COMPANY_ADMIN',
          'TRANSPORT_COMPANY',
          ids.company2,
        ],
        [rider, '0978005001', 'PASSANGER', 'PASSANGER', null],
      ].map(([id, phone, role, realm, companyId]) => ({
        id: id!,
        firstName: 'F50',
        lastName: 'Admin',
        phone: phone!,
        role: role as never,
        realm: realm as never,
        companyId,
      })),
    });
    await prisma.$executeRaw`
      INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                         "seatLayout", "createdById", "createdAt", "updatedAt")
      VALUES (${smallBus}::uuid, ${ids.company1}::uuid, ${ids.model1}::uuid, 'AA-F50', 'F50',
              'active', ${JSON.stringify([
                [
                  { type: 'seat', seatNumber: '1' },
                  { type: 'seat', seatNumber: '2' },
                ],
              ])}::json,
              ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
    for (const [id, status, offset] of [
      [trip, 'scheduled', 48],
      [cancelled, 'cancelled', 48],
      [departed, 'scheduled', -1],
    ] as const) {
      const dep = new Date(
        Math.floor((Date.now() + offset * hour) / 60_000) * 60_000,
      );
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                           "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
                ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 4, 4, 0,
                ${status}::trips_status_enum, ${dep}, ${new Date(dep.getTime() + 6 * hour)},
                ${day(5)}, ${day(5)})`;
      for (const n of ['1', '2', '3', '4']) {
        await prisma.$executeRaw`
          INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
          VALUES (${id}::uuid, ${n}, ${day(5)}, ${day(5)})`;
      }
    }
  });

  it('blocks available seats: out of sale, still counted; blocking again changes nothing', async () => {
    const body = await dto(BlockSeatsDto, {
      seatNumbers: [' 3', '4', '3'],
      reason: '  Reserved for the crew ',
    });
    expect(body.errors).toEqual([]);
    expect(await t.setSeatsBlocked(adm1, trip, body.value, true)).toEqual({
      tripId: trip,
      blocked: ['3', '4'],
      totalSeats: 4,
      availableSeats: 2,
      bookedSeats: 0,
    });
    expect(await seat('3')).toMatchObject({
      status: 'BLOCKED',
      blockedById: admin1,
      blockReason: 'Reserved for the crew',
    });
    expect((await seat('3'))?.blockedAt).toBeInstanceOf(Date);
    expect(
      await t.setSeatsBlocked(adm1, trip, { seatNumbers: ['3'] }, true),
    ).toMatchObject({ blocked: [], availableSeats: 2 });

    for (const bad of [{ seatNumbers: [] }, { seatNumbers: [''] }, {}]) {
      expect((await dto(BlockSeatsDto, bad)).errors).toEqual(['seatNumbers']);
    }
    expect(
      (
        await dto(BlockSeatsDto, {
          seatNumbers: ['1'],
          reason: 'x'.repeat(201),
        })
      ).errors,
    ).toEqual(['reason']);
  });

  it('nobody can book a blocked seat; a held or booked seat cannot be blocked', async () => {
    expect(await failure(() => book('3'))).toEqual({
      status: 409,
      message: 'Seat 3 is no longer available',
    });
    const detail = await s.getTripDetail(trip);
    const map = Object.fromEntries(
      detail.tripSeats.map((x) => [x.seatNumber, x.status]),
    );
    expect(map).toEqual({
      '1': 'AVAILABLE',
      '2': 'AVAILABLE',
      '3': 'BLOCKED',
      '4': 'BLOCKED',
    });
    expect(JSON.stringify(detail)).not.toContain('Reserved for the crew');

    await book('1'); // held while the payment is pending
    expect(
      await failure(() =>
        t.setSeatsBlocked(adm1, trip, { seatNumbers: ['1', '2'] }, true),
      ),
    ).toEqual({
      status: 409,
      message: 'Seat 1 is held or booked and cannot be blocked.',
    });
    expect((await seat('2'))?.status).toBe('AVAILABLE'); // nothing changed
    expect(
      await failure(() =>
        t.setSeatsBlocked(adm1, trip, { seatNumbers: ['9'] }, true),
      ),
    ).toEqual({ status: 400, message: 'Seat 9 does not exist on this trip' });
  });

  it('the company admin sees every seat, who blocked it and why, and the booking on it', async () => {
    const view = await t.listSeats(adm1, trip);
    expect(view).toMatchObject({
      tripId: trip,
      totalSeats: 4,
      availableSeats: 1,
    });
    expect(view.seats.map((x) => [x.seatNumber, x.status])).toEqual([
      ['1', 'HELD'],
      ['2', 'AVAILABLE'],
      ['3', 'BLOCKED'],
      ['4', 'BLOCKED'],
    ]);
    expect(view.seats[0].bookingReference).toMatch(BOOKING_REFERENCE_PATTERN);
    expect(view.seats[0].heldUntil).toBeInstanceOf(Date);
    expect(view.seats[2].blocked).toMatchObject({
      by: 'F50 Admin',
      reason: 'Reserved for the crew',
    });
    expect(view.seats[1].blocked).toBeNull();
    expect(await failure(() => t.listSeats(adm2, trip))).toEqual({
      status: 404,
      message: 'Trip not found.',
    });
  });

  it('unblocks: back on sale; an available seat is left as it is; a held seat is refused', async () => {
    expect(
      await t.setSeatsBlocked(adm1, trip, { seatNumbers: ['4', '2'] }, false),
    ).toEqual({
      tripId: trip,
      unblocked: ['4'],
      totalSeats: 4,
      availableSeats: 2,
      bookedSeats: 0,
    });
    expect(await seat('4')).toEqual({
      status: 'AVAILABLE',
      blockedAt: null,
      blockedById: null,
      blockReason: null,
    });
    expect(
      await failure(() =>
        t.setSeatsBlocked(adm1, trip, { seatNumbers: ['1'] }, false),
      ),
    ).toEqual({
      status: 409,
      message: 'Seat 1 is held or booked, not blocked.',
    });
  });

  it("another company's, a cancelled or a departed trip cannot be changed", async () => {
    const one = { seatNumbers: ['2'] };
    expect(
      await failure(() => t.setSeatsBlocked(adm2, trip, one, true)),
    ).toEqual({
      status: 404,
      message: 'Trip not found.',
    });
    expect(
      await failure(() => t.setSeatsBlocked(adm1, cancelled, one, true)),
    ).toEqual({
      status: 409,
      message: "A cancelled or completed trip's seats can no longer change.",
    });
    expect(
      await failure(() => t.setSeatsBlocked(adm1, departed, one, false)),
    ).toEqual({
      status: 409,
      message: 'The trip has already departed; its seats can no longer change.',
    });
  });

  it('a bus change keeps a company block where the new bus has the seat', async () => {
    // seat 2 blocked; seat 3 blocked but not on the small bus; seat 1 held
    await t.setSeatsBlocked(adm1, trip, { seatNumbers: ['2'] }, true);
    await t.update(adm1, trip, { busId: smallBus });
    expect((await seat('2'))?.status).toBe('BLOCKED');
    expect((await seat('2'))?.blockedById).toBe(admin1);
    expect(await seat('3')).toBeNull(); // never booked: removed with the old bus
    expect(await counts()).toEqual({
      totalSeats: 2,
      availableSeats: 0,
      bookedSeats: 0,
    });

    await t.update(adm1, trip, { busId: ids.bus1 });
    expect((await seat('2'))?.status).toBe('BLOCKED');
    expect((await seat('3'))?.status).toBe('AVAILABLE');
    expect(await counts()).toEqual({
      totalSeats: 4,
      availableSeats: 2,
      bookedSeats: 0,
    });

    // a seat the bus no longer has (F40) is neither listed nor unblocked
    await prisma.$executeRaw`
      UPDATE trip_seats SET status = 'BLOCKED' WHERE "tripId" = ${trip}::uuid AND "seatNumber" = '4'`;
    expect(
      (await t.listSeats(adm1, trip)).seats.map((x) => x.seatNumber),
    ).toEqual(['1', '2', '3']);
    expect(
      await failure(() =>
        t.setSeatsBlocked(adm1, trip, { seatNumbers: ['4'] }, false),
      ),
    ).toEqual({ status: 400, message: 'Seat 4 does not exist on this trip' });
    await prisma.$executeRaw`
      UPDATE trip_seats SET status = 'AVAILABLE' WHERE "tripId" = ${trip}::uuid AND "seatNumber" = '4'`;
  });

  it('the database keeps a block consistent; only company admins call these endpoints', async () => {
    expect(
      JSON.stringify(
        await errorOf(
          () => prisma.$executeRaw`
            UPDATE trip_seats SET "blockedAt" = NOW(), "blockedById" = ${admin1}::uuid
            WHERE "tripId" = ${trip}::uuid AND "seatNumber" = '3'`,
        ),
      ),
    ).toContain('CHK_trip_seats_block');
    expect(
      JSON.stringify(
        await errorOf(
          () => prisma.$executeRaw`
            UPDATE trip_seats SET "blockReason" = 'x'
            WHERE "tripId" = ${trip}::uuid AND "seatNumber" = '3'`,
        ),
      ),
    ).toContain('CHK_trip_seats_block');

    const access = (method: keyof TripChangesController) =>
      new Reflector().get<unknown>(
        ACCESS_KEY,
        TripChangesController.prototype[method] as () => unknown,
      );
    for (const m of ['seats', 'blockSeats', 'unblockSeats'] as const) {
      expect(access(m)).toEqual({
        realms: ['TRANSPORT_COMPANY'],
        roles: ['COMPANY_ADMIN'],
        mode: 'AND',
      });
    }
  });
});

describe('F58: StarPay is called through a client that tests can replace', () => {
  const hour = 3_600_000;
  const trip = randomUUID();
  const rider = randomUUID();
  const orders: unknown[] = [];
  let next: () => Promise<StarPayCreateOrderResponse>;
  const fake = {
    createOrder: (order: unknown) => {
      orders.push(order);
      return next();
    },
  } as unknown as StarPayClient;
  const service = () =>
    new BookingService(
      prisma,
      new SeatInventoryService(),
      new BookingLookupLimiter(redis as unknown as Redis),
      new SavedPassengersService(prisma),
      fake,
      new ChapaClient(),
    );
  const book = (seatNumber: string, phone = '0978005801') =>
    service().createBooking(
      {
        tripId: trip,
        passengers: [{ fullName: 'Rider F58', phone, seatNumber }],
      } as CreateBookingDTO,
      { userId: rider, realm: 'PASSANGER' },
    );

  beforeAll(async () => {
    await prisma.user.create({
      data: {
        id: rider,
        firstName: 'F58',
        lastName: 'Rider',
        phone: '0978005801',
        role: 'PASSANGER' as never,
        realm: 'PASSANGER' as never,
      },
    });
    const dep = new Date(
      Math.floor((Date.now() + 48 * hour) / 60_000) * 60_000,
    );
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${trip}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
              ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 2, 2, 0,
              'scheduled'::trips_status_enum, ${dep}, ${new Date(dep.getTime() + 6 * hour)},
              now(), now())`;
    for (const n of ['1', '2']) {
      await prisma.$executeRaw`
        INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
        VALUES (${trip}::uuid, ${n}, now(), now())`;
    }
  });

  it('the order is sent in our terms; its id is saved; axios is not used', async () => {
    next = () => Promise.resolve({ data: { order_id: 'ORD-F58-1' } });
    const result = (await book('1')) as { booking: { id: string } };
    expect(mockedPost).not.toHaveBeenCalled();
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({
      customerName: 'F58 Rider',
      customerPhoneNumber: '0978005801',
      orderReference: result.booking.id,
      items: [expect.objectContaining({ productId: trip, quantity: 1 })],
    });
    expect(
      await prisma.booking.findUniqueOrThrow({
        where: { id: result.booking.id },
        select: { orderNumber: true },
      }),
    ).toEqual({ orderNumber: 'ORD-F58-1' });
  });

  it('a failing client cancels the hold with a 502', async () => {
    next = () => Promise.reject(new Error('timeout of 15000ms exceeded'));
    const e = (await errorOf(() => book('2', '0978005802'))) as {
      status?: number;
      message?: string;
    };
    expect({ status: e.status, message: e.message }).toEqual({
      status: 502,
      message: 'Unable to initiate payment. Please try again.',
    });
    expect(
      await prisma.tripSeat.findFirstOrThrow({
        where: { tripId: trip, seatNumber: '2' },
        select: { status: true, bookingId: true },
      }),
    ).toEqual({ status: 'AVAILABLE', bookingId: null });
  });
});

describe('Chapa (user decision 2026-12-28): hosted payment, confirmed only by its verify API', () => {
  const hour = 3_600_000;
  const trip = randomUUID();
  const rider = randomUUID();
  const created: Record<string, unknown>[] = [];
  const verified: string[] = [];
  let verifyNext: (reference: string) => Promise<ChapaVerification>;
  let createNext: () => Promise<{
    checkoutUrl: string;
    reference: string;
    expiresAt: string | null;
  }>;
  const starPayCalls: unknown[] = [];
  const fakeStarPay = {
    createOrder: (order: unknown) => {
      starPayCalls.push(order);
      return Promise.reject(new Error('StarPay must not be called'));
    },
  } as unknown as StarPayClient;
  const fakeChapa = {
    createHostedPayment: (payment: Record<string, unknown>) => {
      created.push(payment);
      return createNext();
    },
    verifyPayment: (reference: string) => {
      verified.push(reference);
      return verifyNext(reference);
    },
  } as unknown as ChapaClient;
  // Built in beforeAll: `prisma` is set in the file's own beforeAll.
  let service: BookingService;
  const book = async (seatNumber: string) =>
    (await service.createBooking(
      {
        tripId: trip,
        // A guest per seat: one passenger may not hold overlapping bookings.
        contactPersonName: `Hana Chapa${seatNumber}`,
        contactPersonPhone: `097800590${seatNumber}`,
        passengers: [
          {
            fullName: `Hana Chapa${seatNumber}`,
            phone: `097800590${seatNumber}`,
            seatNumber,
          },
        ],
      } as CreateBookingDTO,
      null,
    )) as unknown as {
      gateway: string;
      data: { payment_url: string; order_id: string };
      booking: { id: string; bookingReference: string; totalAmount: string };
    };
  const verification = (
    over: Partial<ChapaVerification> = {},
  ): ChapaVerification => ({
    status: 'SUCCESS',
    amount: null,
    serviceFee: null,
    currency: 'ETB',
    merchantReference: null,
    chapaReference: 'CHref',
    paymentMethod: 'telebirr',
    ...over,
  });
  const cents = (total: string) => Math.round(Number(total) * 100);
  const state = (bookingId: string) =>
    prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: { status: true, reviewRequired: true, orderNumber: true },
    });
  const saved: Record<string, string | undefined> = {};
  let chapaOrders = 0;

  beforeAll(async () => {
    for (const key of [
      'PAYMENT_GATEWAY',
      'CHAPA_RETURN_URL',
      'CHAPA_API_KEY',
    ]) {
      saved[key] = process.env[key];
    }
    process.env.PAYMENT_GATEWAY = 'chapa';
    process.env.CHAPA_RETURN_URL = 'https://web.test/booking/return';
    process.env['CHAPA_API_KEY'] = 'CHAPA_TEST_PRIV_test';
    service = new BookingService(
      prisma,
      new SeatInventoryService(),
      new BookingLookupLimiter(redis as unknown as Redis),
      new SavedPassengersService(prisma),
      fakeStarPay,
      fakeChapa,
    );

    await prisma.user.create({
      data: {
        id: rider,
        firstName: 'Hana',
        lastName: 'Chapa',
        phone: '0978005901',
        role: 'PASSANGER' as never,
        realm: 'PASSANGER' as never,
      },
    });
    const dep = new Date(
      Math.floor((Date.now() + 48 * hour) / 60_000) * 60_000,
    );
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${trip}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
              ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 360, 500, 500, 6, 6, 0,
              'scheduled'::trips_status_enum, ${dep}, ${new Date(dep.getTime() + 6 * hour)},
              now(), now())`;
    for (const n of ['1', '2', '3', '4', '5', '6']) {
      await prisma.$executeRaw`
        INSERT INTO trip_seats ("tripId", "seatNumber", "createdAt", "updatedAt")
        VALUES (${trip}::uuid, ${n}, now(), now())`;
    }
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    created.length = 0;
    verified.length = 0;
    createNext = () => {
      const reference = `CH${(++chapaOrders).toString().padStart(3, '0')}`;
      return Promise.resolve({
        checkoutUrl: `https://checkout.chapa.global/${reference}`,
        reference,
        expiresAt: '2026-12-29T10:00:00Z',
      });
    };
  });

  it('creates a Chapa payment in cents for the booking reference and answers in StarPay shape', async () => {
    const result = await book('1');
    expect(starPayCalls).toHaveLength(0);
    expect(result.gateway).toBe('chapa');
    expect(result.data).toMatchObject({
      payment_url: 'https://checkout.chapa.global/CH001',
      order_id: 'CH001',
    });
    expect(created).toEqual([
      {
        amountCents: cents(result.booking.totalAmount),
        merchantReference: result.booking.bookingReference,
        customerName: 'Hana Chapa1',
        customerPhoneNumber: '0978005901',
        title: `Pro-Bus booking ${result.booking.bookingReference}`,
        description: expect.stringMatching(
          / to .*, 1 seat\(s\)$/,
        ) as unknown as string,
        returnUrl: `https://web.test/booking/return?bookingId=${result.booking.id}`,
        bookingId: result.booking.id,
      },
    ]);
    expect(await state(result.booking.id)).toMatchObject({
      status: 'pending',
      orderNumber: 'CH001',
    });
    const payment = await prisma.payment.findFirstOrThrow({
      where: { bookingId: result.booking.id },
      select: { gatewayTransactionId: true, paymentMetadata: true },
    });
    expect(payment).toEqual({
      gatewayTransactionId: 'CH001',
      paymentMetadata: { gateway: 'chapa' },
    });
  });

  it('the status poll asks Chapa, confirms a matching SUCCESS once, and then stops asking', async () => {
    const { booking } = await book('2');
    // The customer paid Chapa's fee on top: amount = total + fee.
    const fee = Math.round(cents(booking.totalAmount) * 0.025);
    verifyNext = () =>
      Promise.resolve(
        verification({
          amount: cents(booking.totalAmount) + fee,
          serviceFee: fee,
          merchantReference: booking.bookingReference,
        }),
      );
    const status = await service.getBookingStatus(booking.id);
    expect(verified).toEqual([booking.bookingReference]);
    // The estimate comes from the enabled Chapa fee (seeded 2.5 %).
    const estimate = new Prisma.Decimal(booking.totalAmount)
      .mul('0.025')
      .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
    expect(status).toMatchObject({
      status: 'confirmed',
      paymentGateway: 'chapa',
      gatewayFeeType: 'percentage',
      gatewayFeeValue: '2.50',
      gatewayFee: estimate.toFixed(2),
      gatewayTotal: estimate.add(booking.totalAmount).toFixed(2),
    });
    // What Chapa reported it took is kept on the payment.
    expect(
      (
        await prisma.payment.findFirstOrThrow({
          where: { bookingId: booking.id },
          select: { gatewayFee: true },
        })
      ).gatewayFee.toFixed(2),
    ).toBe((fee / 100).toFixed(2));
    const seat = await prisma.bookingPassenger.findFirstOrThrow({
      where: { bookingId: booking.id },
      select: { ticketNumber: true },
    });
    expect(seat.ticketNumber).toMatch(/^\d{6}$/);
    expect(
      await prisma.payment.findFirstOrThrow({
        where: { bookingId: booking.id },
        select: { status: true },
      }),
    ).toEqual({ status: 'completed' });
    expect(
      await prisma.auditLog.findFirstOrThrow({
        where: { entityId: booking.id, action: 'payment.confirmed' },
        select: { details: true },
      }),
    ).toMatchObject({ details: { gateway: 'chapa' } });

    // Confirmed: neither polls nor the webhook ask Chapa again.
    await service.getBookingStatus(booking.id);
    expect(
      await service.chapaWebhook({
        merchant_reference: booking.bookingReference,
      }),
    ).toEqual({ received: true, outcome: 'already_confirmed' });
    expect(verified).toHaveLength(1);
  });

  it('a pending Chapa payment leaves the booking pending; polls ask at most every 5 seconds', async () => {
    const { booking } = await book('3');
    verifyNext = () => Promise.resolve(verification({ status: 'PENDING' }));
    expect(await service.getBookingStatus(booking.id)).toMatchObject({
      status: 'pending',
    });
    await service.getBookingStatus(booking.id);
    expect(verified).toHaveLength(1);
    // A Chapa outage on a poll is not an error for the page.
    verifyNext = () => Promise.reject(new Error('timeout'));
    await service
      .chapaWebhook({
        merchant_reference: booking.bookingReference,
      })
      .catch(() => undefined);
    expect((await state(booking.id)).status).toBe('pending');
  });

  it('the webhook body is not trusted: a FAILED verify releases the seats, whatever the body says', async () => {
    const { booking } = await book('4');
    verifyNext = () => Promise.resolve(verification({ status: 'FAILED' }));
    expect(
      await service.chapaWebhook({
        event: 'payment.success',
        status: 'success',
        merchant_reference: booking.bookingReference,
      }),
    ).toEqual({ received: true, outcome: 'payment_failed' });
    expect((await state(booking.id)).status).toBe('cancelled');
    expect(
      await prisma.tripSeat.findFirstOrThrow({
        where: { tripId: trip, seatNumber: '4' },
        select: { status: true, bookingId: true },
      }),
    ).toEqual({ status: 'AVAILABLE', bookingId: null });
  });

  it('a SUCCESS for the wrong amount is not confirmed: manual review', async () => {
    const { booking } = await book('5');
    verifyNext = () =>
      Promise.resolve(
        verification({ amount: cents(booking.totalAmount) - 100 }),
      );
    expect(
      await service.chapaWebhook({
        merchant_reference: booking.bookingReference,
      }),
    ).toEqual({ received: true, outcome: 'review_required' });
    expect(await state(booking.id)).toMatchObject({
      status: 'pending',
      reviewRequired: true,
    });
  });

  it('an unknown or missing reference is acknowledged without asking Chapa', async () => {
    expect(
      await service.chapaWebhook({ merchant_reference: 'BT-NOPE0000' }),
    ).toEqual({
      received: true,
      outcome: 'unmatched',
    });
    expect(await service.chapaWebhook({})).toEqual({
      received: true,
      outcome: 'unmatched',
    });
    expect(await service.chapaWebhook(null)).toEqual({
      received: true,
      outcome: 'unmatched',
    });
    expect(verified).toHaveLength(0);
  });

  it('the webhook answers 502 when Chapa cannot be asked, so Chapa sends it again', async () => {
    const { booking } = await book('6');
    verifyNext = () => Promise.reject(new Error('socket hang up'));
    const e = (await errorOf(() =>
      service.chapaWebhook({ merchant_reference: booking.bookingReference }),
    )) as { status?: number };
    expect(e.status).toBe(502);
    expect((await state(booking.id)).status).toBe('pending');
    await prisma.$transaction((tx) =>
      service.releaseBookingHold(
        tx,
        { id: booking.id, status: AppBookingStatus.PENDING, tripId: trip },
        AppBookingStatus.CANCELLED,
        'test cleanup',
        'cancelled',
      ),
    );
  });

  it('a failed Chapa call cancels the hold with a 502; a missing key or return address refuses before holding', async () => {
    createNext = () =>
      Promise.reject(new Error('Request failed with status code 403'));
    const e = (await errorOf(() => book('4'))) as { status?: number };
    expect(e.status).toBe(502);
    expect(
      await prisma.tripSeat.findFirstOrThrow({
        where: { tripId: trip, seatNumber: '4' },
        select: { status: true },
      }),
    ).toEqual({ status: 'AVAILABLE' });

    for (const key of ['CHAPA_API_KEY', 'CHAPA_RETURN_URL']) {
      const value = process.env[key];
      delete process.env[key];
      const refused = (await errorOf(() => book('4'))) as { status?: number };
      process.env[key] = value;
      expect(refused.status).toBe(503);
    }
  });
});

describe('F51: the actions in this file left audit entries with the right company', () => {
  it('records every audited booking, boarding, refund and trip action', async () => {
    const actions = (
      await prisma.auditLog.findMany({
        distinct: ['action'],
        select: { action: true },
      })
    )
      .map((r) => r.action)
      .sort();
    expect(actions).toEqual(
      expect.arrayContaining([
        'booking.cancelled',
        'booking.cash_sale',
        'broadcast.sent',
        'notification.resent',
        'passenger.boarded',
        'payment.confirmed',
        'payment.failed',
        'rating.hidden',
        'rating.unhidden',
        'refund.paid',
        'sales_shift.closed',
        'trip.cancelled',
        'trip.completed',
        'trip.conductor_assigned',
        'trip.deleted',
        'trip.seats_blocked',
        'trip.seats_unblocked',
        'trip.updated',
      ]),
    );
  });

  it("files each entry under its booking's, refund's or trip's company", async () => {
    const wrong = await prisma.$queryRaw<{ action: string; n: number }[]>`
      SELECT a.action, count(*)::int AS n
      FROM audit_logs a
      LEFT JOIN bookings b ON a."entityType" = 'booking' AND b.id = a."entityId"
      LEFT JOIN refunds r ON a."entityType" = 'refund' AND r.id = a."entityId"
      LEFT JOIN bookings rb ON rb.id = r."bookingId"
      LEFT JOIN trips t ON t.id = COALESCE(
        CASE WHEN a."entityType" = 'trip' THEN a."entityId" END, b."tripId", rb."tripId")
      WHERE a."entityType" IN ('booking', 'refund', 'trip')
        AND a.action <> 'trip.deleted'
        AND (t.id IS NULL OR a."companyId" IS DISTINCT FROM t."companyId")
      GROUP BY a.action`;
    expect(wrong).toEqual([]);
  });

  it('names the acting user for staff actions and none for gateway callbacks', async () => {
    const rows = await prisma.$queryRaw<{ action: string; missing: number }[]>`
      SELECT action, count(*)::int AS missing FROM audit_logs
      WHERE "actorId" IS NULL
      GROUP BY action ORDER BY action`;
    // Gateway callbacks have no user; a cancellation by SMS code has none
    // either, nor the Chapa fee the gateway_fees migration seeded.
    for (const row of rows) {
      expect([
        'payment.confirmed',
        'payment.failed',
        'booking.cancelled',
        'gateway_fee.created',
      ]).toContain(row.action);
    }
    expect(
      await prisma.auditLog.count({
        where: {
          action: { in: ['payment.confirmed', 'payment.failed'] },
          NOT: { actorId: null },
        },
      }),
    ).toBe(0);
  });
});

describe('Home discovery: popular routes and verified operators (mobile Home, decisions 2026-12-29)', () => {
  // A far-future "now", so only the trips seeded here are in its window.
  const now = new Date('2098-03-01T06:00:00Z');
  const hour = 3_600_000;
  const cityHawassa = randomUUID();
  const terminalHawassa = randomUUID();
  const busy = randomUUID(); // ACTIVE, rated 5, sleeper + standard buses
  const quiet = randomUUID(); // ACTIVE, no reviews
  const pending = randomUUID(); // PENDING: never listed
  const sleeperModel = randomUUID();
  const sleeperBus = randomUUID();
  const retiredBus = randomUUID();
  let discovery: DiscoveryService;

  const trip = async (
    companyId: string,
    from: string,
    fromTerminal: string,
    to: string,
    toTerminal: string,
    hoursFromNow: number,
    fare: number,
    status = 'scheduled',
  ) => {
    const id = randomUUID();
    const fleet = await fleetOf(companyId);
    const dep = new Date(now.getTime() + hoursFromNow * hour);
    const arr = new Date(dep.getTime() + 4 * hour);
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime",
                         "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${companyId}::uuid, ${fleet.route}::uuid, ${fleet.bus}::uuid,
              ${fleet.driver}::uuid, ${from}::uuid, ${fromTerminal}::uuid, ${to}::uuid,
              ${toTerminal}::uuid, 240, ${fare}, ${fare + 100}, 4, 4, 0,
              ${status}::trips_status_enum, ${dep}, ${arr}, ${now}, ${now})`;
    return id;
  };
  const paidBooking = async (
    tripId: string,
    paidDaysAgo: number,
    status = 'confirmed',
  ) => {
    await prisma.$executeRaw`
      INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee",
                            "totalAmount", "bookingReference", "contactPhone", "contactName",
                            "paymentTime")
      VALUES (${randomUUID()}::uuid, ${tripId}::uuid, ${status}::bookings_status_enum, 'self',
              500, 0, 500, ${`HD${randomUUID().slice(0, 8)}`}, '0978009901', 'Home Contact',
              ${new Date(now.getTime() - paidDaysAgo * 24 * hour)})`;
  };

  beforeAll(async () => {
    discovery = new DiscoveryService(prisma);
    await prisma.$executeRaw`
      INSERT INTO cities (id, region, "cityName", "createdAt", "updatedAt")
      VALUES (${cityHawassa}::uuid, 'Sidama', 'Hawassa', ${now}, ${now})`;
    await prisma.$executeRaw`
      INSERT INTO terminals (id, name, coordinates, "isActive", "cityId", "createdAt", "updatedAt")
      VALUES (${terminalHawassa}::uuid, 'Hawassa Main', NULL, true, ${cityHawassa}::uuid,
              ${now}, ${now})`;
    for (const [id, name, lic, status] of [
      [busy, 'Home Busy Bus', 'LIC-HOME1', 'ACTIVE'],
      [quiet, 'Home Quiet Bus', 'LIC-HOME2', 'ACTIVE'],
      [pending, 'Home Pending Bus', 'LIC-HOME3', 'PENDING'],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                         status, "commissionValue", "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${lic}, ${name}, '0911119901', 'Addis Ababa', 'Addis Ababa',
                ${status}::transport_companies_status_enum, 7.5, ${now}, ${now})`;
    }
    await prisma.$executeRaw`
      INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats", class,
                              "seatLayout", enabled, "createdById", "createdAt", "updatedAt")
      VALUES (${sleeperModel}::uuid, 'Home Sleeper', 'Yutong', 2024, 4, 'sleeper',
              ${JSON.stringify(layout)}::json, true, ${ids.admin}::uuid, ${now}, ${now})`;
    await prisma.$executeRaw`
      INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                         "seatLayout", "createdById", "createdAt", "updatedAt")
      VALUES (${sleeperBus}::uuid, ${busy}::uuid, ${sleeperModel}::uuid, 'HOME-SL', 'H1',
              'active', ${JSON.stringify(layout)}::json, ${ids.admin}::uuid, ${now}, ${now}),
             (${retiredBus}::uuid, ${quiet}::uuid, ${sleeperModel}::uuid, 'HOME-RT', 'H2',
              'retired', ${JSON.stringify(layout)}::json, ${ids.admin}::uuid, ${now}, ${now})`;
    await prisma.companyRating.create({
      data: { companyId: busy, rating: 5, passengerPhone: '0978009902' },
    });

    const A = [ids.cityAddis, ids.terminalAddis] as const;
    const D = [ids.cityAdama, ids.terminalAdama] as const;
    const H = [cityHawassa, terminalHawassa] as const;
    // Addis → Adama: 3 upcoming trips, cheapest 300; 1 paid booking
    const ad = await trip(busy, ...A, ...D, 2, 450);
    await trip(quiet, ...A, ...D, 30, 300);
    await trip(busy, ...A, ...D, 100, 500);
    await paidBooking(ad, 3);
    // Addis → Hawassa: 1 upcoming trip but the most booked (2 paid, 1 pending, 1 too old)
    const ah = await trip(quiet, ...A, ...H, 5, 320);
    await paidBooking(ah, 1);
    await paidBooking(ah, 2, 'completed');
    await paidBooking(ah, 1, 'pending');
    await paidBooking(ah, 40);
    // Adama → Addis: 2 upcoming, no bookings
    await trip(busy, ...D, ...A, 10, 400);
    await trip(busy, ...D, ...A, 20, 380);
    // never counted: cancelled, departed, beyond 7 days, a PENDING company
    await trip(busy, ...H, ...A, 5, 100, 'cancelled');
    await trip(busy, ...H, ...A, -1, 100);
    await trip(busy, ...H, ...A, 24 * 8, 100);
    await trip(pending, ...H, ...A, 5, 100);
  });

  it('popular routes: most booked first, then upcoming trips; the lowest seat fare', async () => {
    const result = await discovery.popularRoutes(10, now);
    expect(result).toEqual({
      windowDays: 7,
      data: [
        {
          originCity: { id: ids.cityAddis, cityName: 'Addis Ababa' },
          destinationCity: { id: cityHawassa, cityName: 'Hawassa' },
          upcomingTrips: 1,
          lowestFare: '320.00',
        },
        {
          originCity: { id: ids.cityAddis, cityName: 'Addis Ababa' },
          destinationCity: { id: ids.cityAdama, cityName: 'Adama' },
          upcomingTrips: 3,
          lowestFare: '300.00',
        },
        {
          originCity: { id: ids.cityAdama, cityName: 'Adama' },
          destinationCity: { id: ids.cityAddis, cityName: 'Addis Ababa' },
          upcomingTrips: 2,
          lowestFare: '380.00',
        },
      ],
    });
    // no booking counts leave the service
    expect(JSON.stringify(result)).not.toMatch(/recentBookings/);
    expect((await discovery.popularRoutes(1, now)).data).toHaveLength(1);
  });

  it('popular routes: nothing upcoming is an empty list', async () => {
    expect(
      await discovery.popularRoutes(4, new Date('2099-12-31T00:00:00Z')),
    ).toEqual({ data: [] });
  });

  it('operators: ACTIVE companies only, best rated first, with the classes of active buses', async () => {
    const { data } = await discovery.operators(20);
    const ids2 = data.map((c) => c.id);
    expect(ids2).not.toContain(pending);
    const busyRow = data.find((c) => c.id === busy);
    expect(busyRow).toMatchObject({
      name: 'Home Busy Bus',
      rating: { average: 5, count: 1 },
    });
    // its own sleeper bus plus the fleet bus fleetOf gave it
    expect(busyRow?.busClasses[0]).toBe('sleeper');
    expect(Object.keys(busyRow ?? {}).sort()).toEqual(
      ['busClasses', 'id', 'logoUrl', 'name', 'rating', 'tradeName'].sort(),
    );
    // a retired bus does not count
    expect(data.find((c) => c.id === quiet)?.busClasses).not.toContain(
      'sleeper',
    );
    // rated before unrated, higher before lower
    const averages = data.map((c) => c.rating.average);
    const firstUnrated = averages.indexOf(null);
    if (firstUnrated >= 0) {
      expect(averages.slice(firstUnrated).every((a) => a === null)).toBe(true);
    }
    const rated = averages.filter((a): a is number => a !== null);
    expect(rated).toEqual([...rated].sort((x, y) => y - x));
    expect((await discovery.operators(1)).data).toHaveLength(1);
  });

  it('query limits: 1 to 10 routes and 1 to 20 operators, 4 by default', async () => {
    const check = async (
      cls: typeof PopularRoutesQueryDto | typeof OperatorsQueryDto,
      body: object,
    ) => {
      const value = plainToInstance(cls, body, {
        enableImplicitConversion: true,
      });
      return { limit: value.limit, errors: (await validate(value)).length };
    };
    expect(await check(PopularRoutesQueryDto, {})).toEqual({
      limit: 4,
      errors: 0,
    });
    expect(await check(PopularRoutesQueryDto, { limit: '11' })).toMatchObject({
      errors: 1,
    });
    expect(await check(OperatorsQueryDto, { limit: '20' })).toEqual({
      limit: 20,
      errors: 0,
    });
    expect(await check(OperatorsQueryDto, { limit: '0' })).toMatchObject({
      errors: 1,
    });
  });
});
