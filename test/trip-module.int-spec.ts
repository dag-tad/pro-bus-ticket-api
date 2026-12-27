/**
 * Characterization tests for the trip service (PRISMA_MIGRATION_PLAN.md step 4e).
 * The snapshots were recorded with the TypeORM implementation; the Prisma
 * implementation must produce the same output.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *   npm run test:db:down
 *
 * Normalization is the one used by catalog-modules.int-spec.ts: JSON round trip,
 * seeded ids become labels, other uuids `<uuid>`, dates not seeded here `<date>`,
 * keys with null values dropped, user secrets dropped.
 */
// Time zone: test/support/global-setup.ts sets TZ=UTC (production runs in UTC).
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AvailableBusesQueryDto } from 'src/dto/trip-search.dto';
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { TripService } from 'src/trip/trip.service';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CreateTripDTO } from 'src/dto/create-trip.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { Reflector } from '@nestjs/core';
import { ACCESS_KEY } from 'src/decorators/access.decorator';
import { TripController } from 'src/trip/trip.controller';
import {
  TripPortalService,
  tripCode,
  tripReaderOf,
} from 'src/trip/trip-portal.service';
import {
  TripListQueryDto,
  UpdateTripLiveStatusDto,
} from 'src/dto/trip-portal.dto';
import { TripChangesController } from 'src/booking/trip-changes.controller';
import { TripChangesService } from 'src/booking/trip-changes.service';
import { SeatInventoryService } from 'src/booking/seat-inventory.service';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

// ---------------------------------------------------------------- service under test

// The snapshots were recorded with the TypeORM service (same scenarios, same
// normalization); since step 4e the service runs on Prisma.
function buildService(client: PrismaService): TripService {
  return new TripService(client);
}

// ---------------------------------------------------------------- seed + normalization

const ids = {
  admin: randomUUID(),
  companyAdmin: randomUUID(),
  userDriver1: randomUUID(),
  userDriver2: randomUUID(),
  company1: randomUUID(),
  company2: randomUUID(),
  cityAddis: randomUUID(),
  cityAdama: randomUUID(),
  terminalAddis: randomUUID(),
  terminalAdama: randomUUID(),
  model1: randomUUID(),
  bus1: randomUUID(),
  bus2: randomUUID(),
  bus3: randomUUID(),
  bus4: randomUUID(),
  bus5: randomUUID(),
  driver1: randomUUID(),
  driver2: randomUUID(),
  route1: randomUUID(),
  route2: randomUUID(),
  trip1: randomUUID(),
  trip2: randomUUID(),
  trip3: randomUUID(),
  trip4: randomUUID(),
  trip5: randomUUID(),
  trip6: randomUUID(),
};
const labelById = new Map<string, string>(
  Object.entries(ids).map(([k, v]) => [v, `<${k}>`]),
);

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 8, 30, 0));
const at = (iso: string) => new Date(`${iso}Z`);
const seededDates = new Set([
  ...[1, 2, 3, 4, 5, 6, 20, 21].map((n) => day(n).toISOString()),
  ...[
    '2026-03-10T08:00:00',
    '2026-03-10T14:00:00',
    '2026-03-10T06:00:00',
    '2026-03-10T09:00:00',
    '2026-03-09T08:00:00',
    '2026-03-09T12:00:00',
    '2026-03-10T07:00:00',
    '2026-03-10T11:00:00',
    '2026-03-11T00:00:00',
    '2026-03-11T04:00:00',
    '2026-03-10T23:30:00',
    '2026-03-11T03:00:00',
    // F36: newTrip's 08:00 and 12:00 are Ethiopian time (UTC+3)
    '2026-04-01T05:00:00',
    '2026-04-01T09:00:00',
  ].map((iso) => at(iso).toISOString()),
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

function sortBy<T>(list: T[], key: (t: T) => string): T[] {
  return [...list].sort((a, b) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0,
  );
}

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
      message: err.message.replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        (id) => labelById.get(id) ?? '<uuid>',
      ),
    };
  }
}

/** create() returns some exceptions instead of throwing them. */
async function settle(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    const value = await fn();
    if (value instanceof Error) {
      return { returned: await errorOf(() => Promise.reject(value)) };
    }
    return { value: norm(value) };
  } catch (e) {
    return {
      thrown: await errorOf(() => {
        throw e;
      }),
    };
  }
}

function page(over: Partial<PaginationDto> = {}): PaginationDto {
  return Object.assign(new PaginationDto(), over);
}

const layout = [
  [
    { type: 'seat', seatNumber: '1' },
    { type: 'aisle', seatNumber: null },
    { type: 'seat', seatNumber: '2' },
  ],
  [{ type: 'door' }, { type: 'seat', seatNumber: '3' }],
  [
    { type: 'seat', seatNumber: '4' },
    { type: 'restroom', seatNumber: '' },
  ],
];

async function seedUser(
  prisma: PrismaService,
  id: string,
  first: string,
  phone: string,
  companyId: string | null,
  role: string,
  realm: string,
  n: number,
) {
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                       "fanNumber", realm, role, gender, "createdAt", "updatedAt", "companyId")
    VALUES (${id}::uuid, ${first}, 'Tester', ${`${first.toLowerCase()}@x.test`}, ${phone}, 'hash',
            ARRAY['old-hash'], 'FAN', ${realm}::users_realm_enum, ${role}::users_role_enum, 'MALE',
            ${day(n)}, ${day(n)}, ${companyId}::uuid)`;
}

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
  await seedUser(
    prisma,
    ids.admin,
    'Ada',
    '0911000000',
    null,
    'SUPER_ADMIN',
    'SYSTEM',
    1,
  );
  await seedUser(
    prisma,
    ids.companyAdmin,
    'Cora',
    '0911000001',
    ids.company1,
    'COMPANY_ADMIN',
    'TRANSPORT_COMPANY',
    1,
  );
  await seedUser(
    prisma,
    ids.userDriver1,
    'Dawit',
    '0911000002',
    ids.company1,
    'DRIVER',
    'TRANSPORT_COMPANY',
    2,
  );
  await seedUser(
    prisma,
    ids.userDriver2,
    'Elias',
    '0911000003',
    ids.company2,
    'DRIVER',
    'TRANSPORT_COMPANY',
    2,
  );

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
  for (const [id, companyId, plate, num, status, n] of [
    [ids.bus1, ids.company1, 'AA-1', '101', 'active', 1],
    [ids.bus2, ids.company1, 'AA-2', '102', 'active', 2],
    [ids.bus3, ids.company1, 'AA-3', '103', 'maintenance', 3],
    [ids.bus4, ids.company2, 'AA-4', '201', 'active', 4],
    [ids.bus5, ids.company1, 'AA-5', '104', 'active', 5],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                         "seatLayout", "createdById", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${companyId}::uuid, ${ids.model1}::uuid, ${plate}, ${num},
              ${status}::buses_status_enum, ${JSON.stringify(layout)}::json, ${ids.admin}::uuid,
              ${day(n)}, ${day(n)})`;
  }
  await prisma.$executeRaw`
    INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass", status,
                         "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn",
                         "createdAt", "updatedAt") VALUES
      (${ids.driver1}::uuid, ${ids.company1}::uuid, ${ids.userDriver1}::uuid, 'L-1', 'C', 'ACTIVE',
       ${ids.companyAdmin}::uuid, ${day(20)}, ${day(21)}, ${day(3)}, ${day(3)}),
      (${ids.driver2}::uuid, ${ids.company2}::uuid, ${ids.userDriver2}::uuid, 'L-2', 'D', 'ACTIVE',
       ${ids.admin}::uuid, ${day(20)}, ${day(21)}, ${day(3)}, ${day(3)})`;
  await prisma.$executeRaw`
    INSERT INTO driver_bus ("driverId", "busId", "isActive", "assignedAt", "unassignedAt",
                              "createdAt", "updatedAt") VALUES
      (${ids.driver1}::uuid, ${ids.bus2}::uuid, false, ${day(3)}, ${day(4)}, ${day(3)}, ${day(4)}),
      (${ids.driver1}::uuid, ${ids.bus1}::uuid, true, ${day(4)}, NULL, ${day(4)}, ${day(4)}),
      (${ids.driver2}::uuid, ${ids.bus4}::uuid, true, ${day(4)}, NULL, ${day(4)}, ${day(4)})`;
  await prisma.$executeRaw`
    INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                        "destinationTerminalId", description, distance, price, stops, "isActive",
                        "estimatedDurationMinutes", "createdById", "createdAt", "updatedAt") VALUES
      (${ids.route1}::uuid, ${ids.company1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
       ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 'Express', 100, 350.5, '[]'::json, true,
       120, ${ids.admin}::uuid, ${day(5)}, ${day(5)}),
      (${ids.route2}::uuid, ${ids.company2}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
       ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, NULL, 100, 300, NULL, true,
       110, ${ids.admin}::uuid, ${day(6)}, ${day(6)})`;
  for (const [
    id,
    companyId,
    bus,
    driver,
    route,
    from,
    to,
    dep,
    arr,
    fare,
    status,
    n,
  ] of [
    [
      ids.trip1,
      ids.company1,
      ids.bus2,
      ids.driver1,
      ids.route1,
      ids.cityAddis,
      ids.cityAdama,
      '2026-03-10T08:00:00',
      '2026-03-10T14:00:00',
      350.5,
      'scheduled',
      1,
    ],
    [
      ids.trip2,
      ids.company1,
      ids.bus1,
      ids.driver1,
      ids.route1,
      ids.cityAddis,
      ids.cityAdama,
      '2026-03-10T06:00:00',
      '2026-03-10T09:00:00',
      300,
      'completed',
      2,
    ],
    [
      ids.trip3,
      ids.company1,
      ids.bus1,
      ids.driver1,
      ids.route1,
      ids.cityAdama,
      ids.cityAddis,
      '2026-03-09T08:00:00',
      '2026-03-09T12:00:00',
      320,
      'cancelled',
      3,
    ],
    [
      ids.trip4,
      ids.company2,
      ids.bus4,
      ids.driver2,
      ids.route2,
      ids.cityAddis,
      ids.cityAdama,
      '2026-03-10T07:00:00',
      '2026-03-10T11:00:00',
      280.25,
      'scheduled',
      4,
    ],
    [
      ids.trip5,
      ids.company1,
      ids.bus5,
      ids.driver1,
      ids.route1,
      ids.cityAddis,
      ids.cityAdama,
      '2026-03-11T00:00:00',
      '2026-03-11T04:00:00',
      310,
      'scheduled',
      5,
    ],
    [
      ids.trip6,
      ids.company1,
      ids.bus1,
      ids.driver1,
      ids.route1,
      ids.cityAddis,
      ids.cityAdama,
      '2026-03-10T23:30:00',
      '2026-03-11T03:00:00',
      299.99,
      'delayed',
      6,
    ],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                         "availableSeats", "bookedSeats", status, "delayMinutes",
                         "departureTime", "arrivalTime", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${companyId}::uuid, ${route}::uuid, ${bus}::uuid, ${driver}::uuid,
              ${from}::uuid,
              ${from === ids.cityAddis ? ids.terminalAddis : ids.terminalAdama}::uuid,
              ${to}::uuid, ${to === ids.cityAddis ? ids.terminalAddis : ids.terminalAdama}::uuid,
              240, ${fare}, ${fare}, 4, 3, 1, ${status}::trips_status_enum,
              ${status === 'delayed' ? 15 : null}::int, ${at(dep)}::timestamp, ${at(arr)}::timestamp,
              ${day(n)}::timestamp, ${day(n)}::timestamp)`;
  }
}

let prisma: PrismaService;
let s: TripService;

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

// ---------------------------------------------------------------- reads

describe('Trip reads', () => {
  it('findAllTrips: company trips by departure time, with relations', async () => {
    expect(
      norm((await s.findAllTrips(page(), ids.company1)).data),
    ).toMatchSnapshot();
  });

  it('findAllTrips: other company; no company', async () => {
    const other = norm(
      (await s.findAllTrips(page(), ids.company2)).data,
    ) as Row[];
    expect(other.map((t) => t.id)).toMatchSnapshot();
    expect(
      norm((await s.findAllTrips(page(), undefined)).data),
    ).toMatchSnapshot();
  });

  it('getDetail: own trip with bus model and route; other company; no company', async () => {
    expect(norm(await s.getDetail(ids.trip1, ids.company1))).toMatchSnapshot();
    expect(norm(await s.getDetail(ids.trip4, ids.company1))).toMatchSnapshot();
    expect(
      norm(await s.getDetail(ids.trip1, undefined as unknown as string)),
    ).toMatchSnapshot();
  });

  it('searchTrips: by origin and destination city', async () => {
    const result = norm(
      await s.searchTrips({
        ...page(),
        departureCityId: ids.cityAddis,
        arrivalCityId: ids.cityAdama,
        departureDate: '2026-03-10',
      }),
    ) as Row[];
    expect(result.map((t) => t.id)).toMatchSnapshot();
    expect(result.find((t) => t.id === '<trip4>')).toMatchSnapshot();
  });

  it('findAllBusses: active company buses without a scheduled trip that day', async () => {
    for (const departureDate of [
      '2026-03-10',
      '2026-03-10T10:00',
      '2026-03-11',
      '2026-03-12',
    ]) {
      const result = norm(
        await s.findAllBusses(
          Object.assign(page(), { departureDate }),
          ids.company1,
        ),
      ) as { data: Row[]; meta: Row };
      expect({
        departureDate,
        data: sortBy(result.data, (b) => String(b.plateNumber)),
        meta: result.meta,
      }).toMatchSnapshot();
    }
  });

  it('findAllBusses: paging', async () => {
    const result = norm(
      await s.findAllBusses(
        Object.assign(page({ page: 2, limit: 2 }), {
          departureDate: '2026-03-12',
        }),
        ids.company1,
      ),
    ) as { data: Row[]; meta: Row };
    expect({ count: result.data.length, meta: result.meta }).toMatchSnapshot();
  });

  it('getStats: per status and total', async () => {
    expect(await s.getStats(ids.company1)).toMatchSnapshot();
    expect(await s.getStats(ids.company2)).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- create

const newTrip = (over: Partial<CreateTripDTO> = {}): CreateTripDTO =>
  Object.assign(new CreateTripDTO(), {
    routeId: ids.route1,
    driverId: ids.driver1,
    busId: ids.bus5,
    originCityId: ids.cityAddis,
    destinationCityId: ids.cityAdama,
    originTerminalId: ids.terminalAddis,
    destinationTerminalId: ids.terminalAdama,
    departureDateTime: '2026-04-01T08:00',
    arrivalDateTime: '2026-04-01T12:00',
    fare: 410.5,
    estimatedDuration: 240,
    ...over,
  });

const tripSeats = async (tripId: string) =>
  (
    await prisma.tripSeat.findMany({
      where: { tripId },
      orderBy: { seatNumber: 'asc' },
      select: {
        seatNumber: true,
        status: true,
        bookingId: true,
        expiresAt: true,
      },
    })
  ).map((seat) => norm(seat));

describe('Trip create', () => {
  it('creates the trip and one seat per numbered seat of the bus layout', async () => {
    const result = (await s.create({
      userId: ids.companyAdmin,
      trip: newTrip(),
      companyId: ids.company1,
    })) as { id: string };
    expect(norm(result)).toMatchSnapshot();
    const row = await prisma.trip.findUniqueOrThrow({
      where: { id: result.id },
    });
    expect(
      norm({
        ...row,
        baseFare: row.baseFare.toFixed(2),
        currentFare: row.currentFare.toFixed(2),
      }),
    ).toMatchSnapshot();
    expect(await tripSeats(result.id)).toMatchSnapshot();
  });

  it('F36: 08:00 without an offset is Ethiopian time (05:00Z); with an offset, as given', async () => {
    const local = (await s.create({
      userId: ids.companyAdmin,
      trip: newTrip(),
      companyId: ids.company1,
    })) as { id: string; departureTime: Date; arrivalTime: Date };
    expect(local.departureTime.toISOString()).toBe('2026-04-01T05:00:00.000Z');
    expect(local.arrivalTime.toISOString()).toBe('2026-04-01T09:00:00.000Z');
    const utc = (await s.create({
      userId: ids.companyAdmin,
      trip: newTrip({
        departureDateTime: '2026-04-01T08:00Z',
        arrivalDateTime: '2026-04-01T12:00+03:00',
      }),
      companyId: ids.company1,
    })) as { id: string; departureTime: Date; arrivalTime: Date };
    expect(utc.departureTime.toISOString()).toBe('2026-04-01T08:00:00.000Z');
    expect(utc.arrivalTime.toISOString()).toBe('2026-04-01T09:00:00.000Z');
    // later tests count the company's trips
    await prisma.trip.deleteMany({ where: { id: { in: [local.id, utc.id] } } });
  });

  it('missing user, company, bus, driver, route', async () => {
    expect({
      noUserId: await settle(() =>
        s.create({ userId: '', trip: newTrip(), companyId: ids.company1 }),
      ),
      unknownUser: await settle(() =>
        s.create({
          userId: randomUUID(),
          trip: newTrip(),
          companyId: ids.company1,
        }),
      ),
      unknownCompany: await settle(() =>
        s.create({
          userId: ids.companyAdmin,
          trip: newTrip(),
          companyId: randomUUID(),
        }),
      ),
      unknownBus: await settle(() =>
        s.create({
          userId: ids.companyAdmin,
          trip: newTrip({ busId: randomUUID() }),
          companyId: ids.company1,
        }),
      ),
      unknownDriver: await settle(() =>
        s.create({
          userId: ids.companyAdmin,
          trip: newTrip({ driverId: randomUUID() }),
          companyId: ids.company1,
        }),
      ),
      unknownRoute: await settle(() =>
        s.create({
          userId: ids.companyAdmin,
          trip: newTrip({ routeId: randomUUID() }),
          companyId: ids.company1,
        }),
      ),
    }).toMatchSnapshot();
    expect(await prisma.trip.count()).toBe(7);
  });

  it('a layout with a seat number twice is rejected (400 since F06) and no trip is created', async () => {
    await prisma.$executeRaw`
      UPDATE buses SET status = 'active', "seatLayout" = ${JSON.stringify([
        [
          { type: 'seat', seatNumber: '1' },
          { type: 'seat', seatNumber: '1' },
        ],
      ])}::json
      WHERE id = ${ids.bus3}::uuid`;
    expect(
      await errorOf(() =>
        s.create({
          userId: ids.companyAdmin,
          trip: newTrip({ busId: ids.bus3 }),
          companyId: ids.company1,
        }),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        'Seat number 1 appears more than once in the bus seat layout. Fix the bus layout first.',
    });
    expect(await prisma.trip.count({ where: { busId: ids.bus3 } })).toBe(0);
  });
});

// ---------------------------------------------------------------- intended changes

describe('Changes made during the Prisma port (step 4e)', () => {
  it('create returns fares as two-decimal strings (snapshot updated)', async () => {
    const result = (await s.create({
      userId: ids.companyAdmin,
      trip: newTrip({
        busId: ids.bus2,
        fare: 99,
        departureDateTime: '2026-05-01T08:00',
        arrivalDateTime: '2026-05-01T12:00',
      }),
      companyId: ids.company1,
    })) as Row;
    expect({
      baseFare: result.baseFare,
      currentFare: result.currentFare,
    }).toEqual({
      baseFare: '99.00',
      currentFare: '99.00',
    });
  });

  it('searchTrips without a match returns an empty list (was a TypeError)', async () => {
    expect(
      await s.searchTrips({
        ...page(),
        departureCityId: ids.cityAdama,
        arrivalCityId: ids.cityAdama,
        departureDate: '2026-03-10',
      }),
    ).toEqual([]);
  });

  it('trip lists and detail carry no user secrets', async () => {
    const secrets = (value: unknown) =>
      [...SECRET_KEYS].filter((k) => JSON.stringify(value).includes(`"${k}"`));
    expect(secrets((await s.findAllTrips(page(), ids.company1)).data)).toEqual(
      [],
    );
    expect(secrets(await s.getDetail(ids.trip1, ids.company1))).toEqual([]);
    expect(
      secrets(
        await s.searchTrips({
          ...page(),
          departureCityId: ids.cityAddis,
          arrivalCityId: ids.cityAdama,
          departureDate: '2026-03-10',
        }),
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------- F06

describe('F06: a new trip counts the seats it actually has', () => {
  // Bus 3 uses model 1, whose totalSeats is 4; each test gives it its own layout.
  const setLayout = (seatLayout: unknown) =>
    prisma.$executeRaw`
      UPDATE buses SET status = 'active',
        "seatLayout" = ${seatLayout === null ? null : JSON.stringify(seatLayout)}::json
      WHERE id = ${ids.bus3}::uuid`;
  const createOnBus3 = (departure: string) =>
    s.create({
      userId: ids.companyAdmin,
      trip: newTrip({
        busId: ids.bus3,
        departureDateTime: `${departure}T08:00`,
        arrivalDateTime: `${departure}T12:00`,
      }),
      companyId: ids.company1,
    });

  it('counters come from the layout, not the model (model says 4, layout has 3)', async () => {
    await setLayout([
      [
        { type: 'seat', seatNumber: '1' },
        { type: 'aisle', seatNumber: null },
        { type: 'seat', seatNumber: '2' },
      ],
      [{ type: 'seat', seatNumber: '3' }, { type: 'door' }],
    ]);
    const trip = (await createOnBus3('2026-06-01')) as { id: string };
    expect(
      await prisma.trip.findUniqueOrThrow({
        where: { id: trip.id },
        select: { totalSeats: true, availableSeats: true, bookedSeats: true },
      }),
    ).toEqual({ totalSeats: 3, availableSeats: 3, bookedSeats: 0 });
    expect(await prisma.tripSeat.count({ where: { tripId: trip.id } })).toBe(3);
  });

  it('a layout with more seats than the model counts all of them; numeric seat numbers are stored as text', async () => {
    await setLayout([
      [1, 2, 3].map((n) => ({ type: 'seat', seatNumber: n })),
      [4, 5, 6].map((n) => ({ type: 'seat', seatNumber: n })),
    ]);
    const trip = (await createOnBus3('2026-06-02')) as { id: string };
    expect(
      await prisma.trip.findUniqueOrThrow({
        where: { id: trip.id },
        select: { totalSeats: true, availableSeats: true },
      }),
    ).toEqual({ totalSeats: 6, availableSeats: 6 });
    expect(
      (
        await prisma.tripSeat.findMany({
          where: { tripId: trip.id },
          orderBy: { seatNumber: 'asc' },
          select: { seatNumber: true },
        })
      ).map((seat) => seat.seatNumber),
    ).toEqual(['1', '2', '3', '4', '5', '6']);
  });

  it('a layout with no numbered seats, or no layout, is rejected with 400 and no trip is created', async () => {
    const before = await prisma.trip.count();
    const noSeats = {
      error: 'BadRequestException',
      status: 400,
      message:
        'The bus seat layout has no numbered seats. Fix the bus layout first.',
    };
    for (const layout of [
      [],
      [
        [
          { type: 'aisle', seatNumber: null },
          { type: 'door', seatNumber: '' },
        ],
      ],
      null,
      { not: 'rows' },
    ]) {
      await setLayout(layout);
      expect(await errorOf(() => createOnBus3('2026-06-03'))).toEqual(noSeats);
    }
    expect(await prisma.trip.count()).toBe(before);
  });

  it('the database rejects negative counters and more counted seats than seats', async () => {
    const failure = (sql: Promise<unknown>) =>
      sql.then(
        () => 'accepted',
        (e: Error) =>
          e.message.includes('CHK_trips_seat_counters')
            ? 'rejected'
            : e.message,
      );
    // Seeded trip 1: 4 seats, 3 available, 1 booked.
    expect(
      await failure(
        prisma.$executeRaw`UPDATE trips SET "availableSeats" = -1 WHERE id = ${ids.trip1}::uuid`,
      ),
    ).toBe('rejected');
    expect(
      await failure(
        prisma.$executeRaw`UPDATE trips SET "bookedSeats" = -1 WHERE id = ${ids.trip1}::uuid`,
      ),
    ).toBe('rejected');
    expect(
      await failure(
        prisma.$executeRaw`UPDATE trips SET "availableSeats" = 4 WHERE id = ${ids.trip1}::uuid`,
      ),
    ).toBe('rejected');
    // Held seats are in neither counter: a sum below totalSeats is fine.
    expect(
      await failure(
        prisma.$executeRaw`UPDATE trips SET "availableSeats" = 1 WHERE id = ${ids.trip1}::uuid`,
      ),
    ).toBe('accepted');
    await prisma.$executeRaw`UPDATE trips SET "availableSeats" = 3 WHERE id = ${ids.trip1}::uuid`;
  });
});

// ---------------------------------------------------------------- F16e

describe('F16e: a trip uses only its own company bus, driver and route', () => {
  // company1 owns bus5, driver1, route1; company2 owns bus4, driver2, route2.
  it('another company bus, driver or route is not found and nothing is created', async () => {
    const before = await prisma.trip.count();
    const create = (over: Partial<CreateTripDTO>) =>
      s.create({
        userId: ids.companyAdmin,
        companyId: ids.company1,
        trip: newTrip(over),
      });
    // Thrown as 404 since F24; the route message names the route id.
    expect(await errorOf(() => create({ busId: ids.bus4 }))).toMatchObject({
      status: 404,
      message: 'Bus with id = <bus4> not found',
    });
    expect(await errorOf(() => create({ routeId: ids.route2 }))).toMatchObject({
      status: 404,
      message: 'Route with id = <route2> not found',
    });
    expect(
      await errorOf(() => create({ driverId: ids.driver2 })),
    ).toMatchObject({
      status: 404,
      message: 'Driver with id = <driver2> not found',
    });
    expect(await prisma.trip.count()).toBe(before);
  });
});

describe('F35: trip stats per company, or for every company (super admin)', () => {
  it('counts one companyâ€™s trips by status, or every trip when the scope is null', async () => {
    const counts = async (companyId: string | null) =>
      Object.fromEntries(
        (await s.getStats(companyId)).map((row) => [row.status, row.count]),
      );
    const company1 = await counts(ids.company1);
    const all = await counts(null);
    expect(company1.total_trips).toBe(
      await prisma.trip.count({ where: { companyId: ids.company1 } }),
    );
    expect(all.total_trips).toBe(await prisma.trip.count());
    expect(all.total_trips).toBeGreaterThan(company1.total_trips);
    expect(company1.scheduled).toBe(
      await prisma.trip.count({
        where: { companyId: ids.company1, status: 'scheduled' },
      }),
    );
  });
});

describe('F56: the bus list for trip planning takes its paging as query text', () => {
  it('converts what the web app sends, and still needs the day', async () => {
    const parse = async (query: object) => {
      const dto = plainToInstance(AvailableBusesQueryDto, query, {
        enableImplicitConversion: true,
      });
      const errors = await validate(dto, { whitelist: true });
      return {
        page: dto.page,
        limit: dto.limit,
        errors: errors.map((e) => e.property),
      };
    };
    expect(
      await parse({
        page: '2',
        limit: '20',
        search: 'undefined',
        departureDate: '2026-12-25',
      }),
    ).toEqual({ page: 2, limit: 20, errors: [] });
    expect(
      await parse({ page: 'NaN', limit: 'NaN', departureDate: '2026-12-25' }),
    ).toEqual({ page: 1, limit: 10, errors: [] });
    expect((await parse({ page: '1', limit: '10' })).errors).toEqual([
      'departureDate',
    ]);
  });
});

describe('Decisions 2026-12-26: only an active bus is put on a new trip', () => {
  it('a bus in maintenance, inactive or retired is refused with 400 and no trip is created', async () => {
    await prisma.$executeRaw`
      UPDATE buses SET "seatLayout" = ${JSON.stringify([
        [
          { type: 'seat', seatNumber: '1' },
          { type: 'seat', seatNumber: '2' },
        ],
      ])}::json
      WHERE id = ${ids.bus3}::uuid`;
    const before = await prisma.trip.count({ where: { busId: ids.bus3 } });
    for (const status of ['maintenance', 'inactive', 'retired'] as const) {
      await prisma.bus.update({ where: { id: ids.bus3 }, data: { status } });
      expect(
        await errorOf(() =>
          s.create({
            userId: ids.companyAdmin,
            trip: newTrip({
              busId: ids.bus3,
              departureDateTime: '2026-07-01T08:00',
              arrivalDateTime: '2026-07-01T12:00',
            }),
            companyId: ids.company1,
          }),
        ),
      ).toEqual({
        error: 'BadRequestException',
        status: 400,
        message: `Bus 103 is ${status}: only an active bus can be put on a trip.`,
      });
    }
    expect(await prisma.trip.count({ where: { busId: ids.bus3 } })).toBe(
      before,
    );
  });
});

// ---------------------------------------------------------------- trip pages (2026-12-27)

const mockedSendSMS = jest.fn<Promise<boolean>, unknown[]>(() =>
  Promise.resolve(true),
);
jest.mock('src/util/send-message', () => ({
  sendSMS: (...args: unknown[]) => mockedSendSMS(...args),
}));

describe('Trip pages: readers, list, overview, detail, form options, live status (2026-12-27)', () => {
  const p = {
    conductor: randomUUID(),
    disabledConductor: randomUUID(),
    otherConductor: randomUUID(),
    future: randomUUID(),
    arrived: randomUUID(),
    booking1: randomUUID(),
    booking2: randomUUID(),
  };
  const admin1 = {
    userId: ids.companyAdmin,
    role: 'COMPANY_ADMIN',
    realm: 'TRANSPORT_COMPANY',
    companyId: ids.company1,
  };
  const sales1 = { ...admin1, userId: randomUUID(), role: 'SALES' };
  const passenger = { role: 'PASSANGER', realm: 'PASSANGER', companyId: null };
  const superAdmin = { role: 'SUPER_ADMIN', realm: 'SYSTEM', companyId: null };
  let portal: TripPortalService;
  const inTwoDays = new Date(Date.now() + 2 * 24 * 3_600_000);

  beforeAll(async () => {
    portal = new TripPortalService(prisma);
    await seedUser(
      prisma,
      p.conductor,
      'Biniyam',
      '0911000010',
      ids.company1,
      'CONDUCTOR',
      'TRANSPORT_COMPANY',
      2,
    );
    await seedUser(
      prisma,
      p.disabledConductor,
      'Rahel',
      '0911000011',
      ids.company1,
      'CHECKER',
      'TRANSPORT_COMPANY',
      2,
    );
    await prisma.user.update({
      where: { id: p.disabledConductor },
      data: { enabled: false },
    });
    await seedUser(
      prisma,
      p.otherConductor,
      'Tigist',
      '0911000012',
      ids.company2,
      'CONDUCTOR',
      'TRANSPORT_COMPANY',
      2,
    );
    for (const [id, dep, arr] of [
      [p.future, inTwoDays, new Date(inTwoDays.getTime() + 4 * 3_600_000)],
      [
        p.arrived,
        new Date(Date.now() - 6 * 3_600_000),
        new Date(Date.now() - 3_600_000),
      ],
    ] as const) {
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "estimatedDuration", "baseFare", "currentFare", "totalSeats",
                           "availableSeats", "bookedSeats", status, "departureTime", "arrivalTime")
        VALUES (${id}::uuid, ${ids.company1}::uuid, ${ids.route1}::uuid, ${ids.bus1}::uuid,
                ${ids.driver1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
                ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 240, 650, 650, 4, 2, 2,
                'scheduled', ${dep}, ${arr})`;
    }
    // A confirmed booking (contact + one passenger phone) and a pending one (contact only).
    for (const [id, status, ref, contact] of [
      [p.booking1, 'confirmed', 'BT-TRP00001', '0911222333'],
      [p.booking2, 'pending', 'BT-TRP00002', '0911666777'],
    ] as const) {
      await prisma.$executeRaw`
        INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee",
                              "totalAmount", "bookingReference", "contactPhone", "contactName")
        VALUES (${id}::uuid, ${p.future}::uuid, ${status}::bookings_status_enum, 'proxy',
                650, 0, 650, ${ref}, ${contact}, 'Contact')`;
    }
    const seatId = randomUUID();
    const passengerId = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO trip_seats (id, "tripId", "seatNumber", status, "bookingId")
      VALUES (${seatId}::uuid, ${p.future}::uuid, '1', 'BOOKED', ${p.booking1}::uuid)`;
    await prisma.$executeRaw`
      INSERT INTO passengers (id, "fullName", "phoneNumber") VALUES (${passengerId}::uuid, 'Abel', '0911444555')`;
    await prisma.$executeRaw`
      INSERT INTO booking_passengers ("bookingId", "passengerId", "tripSeatId", "tripId",
                                      "seatNumber", "totalAmount", "ticketNumber")
      VALUES (${p.booking1}::uuid, ${passengerId}::uuid, ${seatId}::uuid, ${p.future}::uuid, '1', 650, '123456')`;
  });

  it('readers: passengers and the super admin read every company, staff their own; crew only for staff', async () => {
    expect(tripReaderOf(passenger)).toEqual({ companyId: null, crew: false });
    expect(tripReaderOf({ ...passenger, realm: 'PROXY_BOOKER' })).toEqual({
      companyId: null,
      crew: false,
    });
    expect(tripReaderOf(superAdmin)).toEqual({ companyId: null, crew: true });
    for (const role of [
      'COMPANY_ADMIN',
      'SALES',
      'DRIVER',
      'CONDUCTOR',
      'CHECKER',
    ]) {
      expect(tripReaderOf({ ...admin1, role })).toEqual({
        companyId: ids.company1,
        crew: true,
      });
    }
    for (const actor of [
      { ...admin1, role: 'MAKER' },
      { ...admin1, companyId: null },
      { role: 'SUPER_ADMIN', realm: 'TRANSPORT_COMPANY', companyId: null },
    ]) {
      expect(
        await errorOf(() => Promise.resolve().then(() => tripReaderOf(actor))),
      ).toMatchObject({
        status: 403,
      });
    }
  });

  it('list: scoped, latest departure first, with crew for staff only; status filter and paging', async () => {
    const mine = await portal.list(
      sales1,
      Object.assign(new TripListQueryDto(), { limit: 100 }),
    );
    expect(mine.data.every((t) => t.company.id === ids.company1)).toBe(true);
    expect(mine.data.map((t) => t.id)).not.toContain(ids.trip4);
    expect(mine.data[0].id).toBe(p.future);
    expect(mine.data[0]).toMatchObject({
      code: tripCode(p.future),
      fare: '650.00',
      origin: { city: 'Addis Ababa', terminal: 'Lamberet' },
      destination: { city: 'Adama', terminal: 'Adama Main' },
      bus: { busNumber: '101', plateNumber: 'AA-1' },
      crew: {
        driver: { id: ids.driver1, name: 'Dawit Tester' },
        conductor: null,
      },
    });
    const all = await portal.list(
      passenger,
      Object.assign(new TripListQueryDto(), { limit: 100 }),
    );
    expect(all.data.map((t) => t.id)).toEqual(
      expect.arrayContaining([ids.trip4, p.future]),
    );
    expect(all.data.every((t) => t.crew === null)).toBe(true);
    const everyone = await portal.list(
      superAdmin,
      Object.assign(new TripListQueryDto(), { limit: 100 }),
    );
    expect(everyone.meta.totalItems).toBe(all.meta.totalItems);
    expect(everyone.data.every((t) => t.crew !== null)).toBe(true);

    const cancelled = await portal.list(
      admin1,
      Object.assign(new TripListQueryDto(), { status: 'cancelled' }),
    );
    expect(cancelled.data.map((t) => t.id)).toEqual([ids.trip3]);
    const paged = await portal.list(
      admin1,
      Object.assign(new TripListQueryDto(), { page: 2, limit: 2 }),
    );
    expect(paged.data).toHaveLength(2);
    expect(paged.meta).toMatchObject({ page: 2, limit: 2 });
  });

  it('search: every word matches some field; crew names only for staff; the trip code', async () => {
    const ids1 = async (actor: object, search: string) =>
      (
        await portal.list(
          actor,
          Object.assign(new TripListQueryDto(), { search, limit: 100 }),
        )
      ).data.map((t) => t.id);
    expect(await ids1(admin1, 'adama lamberet')).toEqual(
      expect.arrayContaining([ids.trip1, p.future]),
    );
    expect(await ids1(admin1, 'adama nowhere')).toEqual([]);
    expect((await ids1(admin1, 'dawit')).length).toBeGreaterThan(0);
    expect(await ids1(passenger, 'dawit')).toEqual([]);
    expect(await ids1(passenger, 'sky')).toEqual([ids.trip4]);
    expect(await ids1(admin1, tripCode(p.future))).toEqual([p.future]);
    expect(await ids1(admin1, tripCode(ids.trip4))).toEqual([]);
  });

  it('overview: counts by status, today, and the open trips still to depart', async () => {
    const o = await portal.overview(admin1);
    const mine = await prisma.trip.count({
      where: { companyId: ids.company1 },
    });
    expect(o.total).toBe(mine);
    expect(o.byStatus.cancelled).toBe(1);
    expect(o.upcoming).toEqual({ trips: 1, availableSeats: 2, totalSeats: 4 });
    expect(o.bookable).toBe(1);
    expect((await portal.overview(superAdmin)).total).toBe(
      await prisma.trip.count(),
    );
  });

  it('view: crew and contacts for staff, none for passengers; another company is 404', async () => {
    const staff = await portal.view(sales1, p.future);
    expect(staff.crew).toEqual({
      driver: {
        id: ids.driver1,
        name: 'Dawit Tester',
        phone: '0911000002',
        licenseNumber: 'L-1',
        status: 'ACTIVE',
      },
      conductor: null,
    });
    expect(staff.activeBookings).toBe(2);
    expect(staff.bus).toMatchObject({
      model: 'Coaster',
      manufacturer: 'Toyota',
      class: 'standard',
    });
    expect(staff.route).toMatchObject({
      id: ids.route1,
      price: '350.50',
      distance: 100,
    });
    const pub = await portal.view(passenger, p.future);
    expect(pub.crew).toBeNull();
    expect(pub.activeBookings).toBeNull();
    expect(JSON.stringify(pub)).not.toContain('0911000002');
    expect(await errorOf(() => portal.view(admin1, ids.trip4))).toMatchObject({
      status: 404,
    });
    expect((await portal.view(superAdmin, ids.trip4)).company.id).toBe(
      ids.company2,
    );
  });

  it('form options: own active routes, active buses with their driver, enabled conductors', async () => {
    const o = await portal.formOptions(ids.company1);
    expect(o.routes.map((r) => r.id)).toEqual([ids.route1]);
    expect(o.routes[0]).toMatchObject({ fare: '350.50', durationMinutes: 120 });
    const bus1 = o.buses.find((b) => b.id === ids.bus1);
    expect(bus1).toMatchObject({
      seats: 4,
      driver: { id: ids.driver1, licenseNumber: 'L-1' },
    });
    expect(o.buses.find((b) => b.id === ids.bus5)?.driver).toBeNull();
    expect(o.buses.map((b) => b.id)).not.toContain(ids.bus4);
    expect(o.conductors.map((c) => c.id)).toEqual([p.conductor]);
  });

  it('conductor on create and edit: only an enabled conductor or checker of the company', async () => {
    const created = await s.create({
      userId: ids.companyAdmin,
      trip: newTrip({
        conductorId: p.conductor,
        departureDateTime: '2027-02-01T08:00',
        arrivalDateTime: '2027-02-01T12:00',
      }),
      companyId: ids.company1,
    });
    expect(created!.conductorId).toBe(p.conductor);
    for (const conductorId of [
      p.disabledConductor,
      p.otherConductor,
      ids.userDriver1,
    ]) {
      expect(
        await errorOf(() =>
          s.create({
            userId: ids.companyAdmin,
            trip: newTrip({ conductorId }),
            companyId: ids.company1,
          }),
        ),
      ).toMatchObject({
        status: 400,
        message:
          'The conductor must be an enabled conductor or checker of your company.',
      });
    }
    const changes = new TripChangesService(prisma, new SeatInventoryService());
    expect(
      (await changes.update(admin1, created!.id, { conductorId: null }))
        .conductorId,
    ).toBeNull();
    expect(
      (await changes.update(admin1, created!.id, { conductorId: p.conductor }))
        .conductorId,
    ).toBe(p.conductor);
    expect(
      await errorOf(() =>
        changes.update(admin1, created!.id, { conductorId: p.otherConductor }),
      ),
    ).toMatchObject({ status: 400 });
    expect(
      (await portal.view(admin1, created!.id)).crew?.conductor,
    ).toMatchObject({
      id: p.conductor,
      name: 'Biniyam Tester',
      role: 'CONDUCTOR',
    });
  });

  it('live status: rules, audit, and a new delay sent by SMS to active bookings', async () => {
    const dto = (o: object) => Object.assign(new UpdateTripLiveStatusDto(), o);
    expect(
      await errorOf(() =>
        portal.setLiveStatus(admin1, p.future, dto({ status: 'delayed' })),
      ),
    ).toMatchObject({ status: 400 });
    expect(
      await errorOf(() =>
        portal.setLiveStatus(
          admin1,
          p.future,
          dto({ status: 'on_time', delayMinutes: 5 }),
        ),
      ),
    ).toMatchObject({ status: 400 });
    expect(
      await errorOf(() =>
        portal.setLiveStatus(admin1, ids.trip4, dto({ status: 'on_time' })),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await errorOf(() =>
        portal.setLiveStatus(admin1, ids.trip3, dto({ status: 'on_time' })),
      ),
    ).toMatchObject({ status: 409 });
    expect(
      await errorOf(() =>
        portal.setLiveStatus(
          admin1,
          p.arrived,
          dto({ status: 'delayed', delayMinutes: 10 }),
        ),
      ),
    ).toMatchObject({
      status: 409,
      message: 'The trip has already arrived: mark it completed instead.',
    });

    mockedSendSMS.mockClear();
    const delayed = await portal.setLiveStatus(
      admin1,
      p.future,
      dto({
        status: 'delayed',
        delayMinutes: 25,
        reason: 'Fog on the escarpment',
      }),
    );
    // the pending booking's contact, the confirmed one's contact and its passenger
    expect(delayed).toEqual({
      id: p.future,
      status: 'delayed',
      delayMinutes: 25,
      delayReason: 'Fog on the escarpment',
      notified: 3,
    });
    const sms = await prisma.notification.findMany({
      where: { tripId: p.future, kind: 'schedule_change' },
    });
    expect(sms).toHaveLength(3);
    expect(
      sms.every((m) =>
        m.message?.includes('is delayed by 25 min. Fog on the escarpment'),
      ),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(mockedSendSMS).toHaveBeenCalledTimes(3);

    expect(
      await errorOf(() =>
        portal.setLiveStatus(
          admin1,
          p.future,
          dto({
            status: 'delayed',
            delayMinutes: 25,
            reason: 'Fog on the escarpment',
          }),
        ),
      ),
    ).toMatchObject({
      status: 409,
      message: 'The trip already has this status.',
    });
    // the same delay with a new reason, or a delay without SMS: nothing sent
    expect(
      (
        await portal.setLiveStatus(
          admin1,
          p.future,
          dto({ status: 'delayed', delayMinutes: 25, reason: 'Fog lifting' }),
        )
      ).notified,
    ).toBe(0);
    expect(
      (
        await portal.setLiveStatus(
          admin1,
          p.future,
          dto({ status: 'delayed', delayMinutes: 40, notifyPassengers: false }),
        )
      ).notified,
    ).toBe(0);
    const onTime = await portal.setLiveStatus(
      admin1,
      p.future,
      dto({ status: 'on_time' }),
    );
    expect(onTime).toMatchObject({
      status: 'on_time',
      delayMinutes: null,
      delayReason: null,
      notified: 0,
    });
    expect(
      await prisma.notification.count({ where: { tripId: p.future } }),
    ).toBe(3);

    const audits = await prisma.auditLog.findMany({
      where: { entityId: p.future, action: 'trip.status_changed' },
      orderBy: { createdAt: 'asc' },
    });
    expect(audits.map((a) => a.details)).toEqual([
      {
        from: 'scheduled',
        to: 'delayed',
        delayMinutes: 25,
        reason: 'Fog on the escarpment',
        notified: 3,
      },
      {
        from: 'delayed',
        to: 'delayed',
        delayMinutes: 25,
        reason: 'Fog lifting',
        notified: 0,
      },
      { from: 'delayed', to: 'delayed', delayMinutes: 40, notified: 0 },
      { from: 'delayed', to: 'on_time', delayMinutes: null, notified: 0 },
    ]);
  });

  it('DTOs: list status and live status values are checked', async () => {
    const bad = async (cls: new () => object, body: object) =>
      (await validate(plainToInstance(cls, body))).map(
        (e) => `${e.property}:${Object.keys(e.constraints ?? {})[0]}`,
      );
    expect(await bad(TripListQueryDto, { status: 'late' })).toEqual([
      'status:isIn',
    ]);
    expect(
      await bad(TripListQueryDto, { status: 'delayed', search: 'adama' }),
    ).toEqual([]);
    expect(await bad(UpdateTripLiveStatusDto, { status: 'cancelled' })).toEqual(
      ['status:isIn'],
    );
    expect(
      await bad(UpdateTripLiveStatusDto, {
        status: 'delayed',
        delayMinutes: 0,
      }),
    ).toEqual(['delayMinutes:min']);
    expect(
      await bad(UpdateTripLiveStatusDto, {
        status: 'delayed',
        delayMinutes: 1441,
      }),
    ).toEqual(['delayMinutes:max']);
    expect(
      await bad(UpdateTripLiveStatusDto, {
        status: 'on_time',
        reason: 'x'.repeat(201),
      }),
    ).toEqual(['reason:maxLength']);
  });

  it('access: reads for staff, passengers and the super admin; every write for a company admin only', () => {
    const reflector = new Reflector();
    const readers = {
      mode: 'AND',
      realms: ['SYSTEM', 'TRANSPORT_COMPANY', 'PASSANGER', 'PROXY_BOOKER'],
      roles: [
        'SUPER_ADMIN',
        'COMPANY_ADMIN',
        'SALES',
        'DRIVER',
        'CONDUCTOR',
        'CHECKER',
        'PASSANGER',
      ],
    };
    const adminOnly = {
      mode: 'AND',
      realms: ['TRANSPORT_COMPANY'],
      roles: ['COMPANY_ADMIN'],
    };
    // The handler functions themselves (metadata is keyed by them), not bound calls.
    const handler = (name: keyof TripController) =>
      Object.getOwnPropertyDescriptor(TripController.prototype, name)!
        .value as () => unknown;
    for (const name of ['list', 'overview', 'view'] as const) {
      const h = handler(name);
      expect(reflector.get<unknown>(ACCESS_KEY, h)).toEqual(readers);
    }
    for (const name of ['formOptions', 'setStatus', 'createTrip'] as const) {
      expect(reflector.get<unknown>(ACCESS_KEY, handler(name))).toEqual(
        adminOnly,
      );
    }
    expect(reflector.get<unknown>(ACCESS_KEY, TripChangesController)).toEqual(
      adminOnly,
    );
  });
});

describe('Decision 2026-12-27: a trip runs on its route’s cities and terminals', () => {
  const reverse = randomUUID();
  const admin1 = {
    userId: ids.companyAdmin,
    role: 'COMPANY_ADMIN',
    realm: 'TRANSPORT_COMPANY',
    companyId: ids.company1,
  };
  const at = (day: string) => ({
    departureDateTime: `${day}T08:00`,
    arrivalDateTime: `${day}T12:00`,
  });

  beforeAll(async () => {
    // Company 1's return route: Adama -> Addis Ababa.
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                          "destinationTerminalId", distance, price, "isActive",
                          "estimatedDurationMinutes", "createdById")
      VALUES (${reverse}::uuid, ${ids.company1}::uuid, ${ids.cityAdama}::uuid,
              ${ids.terminalAdama}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              100, 340, true, 120, ${ids.admin}::uuid)`;
  });

  it('create: the places come from the route when not sent; places that differ are refused', async () => {
    const created = await s.create({
      userId: ids.companyAdmin,
      trip: newTrip({
        ...at('2027-03-01'),
        routeId: reverse,
        originCityId: undefined,
        destinationCityId: undefined,
        originTerminalId: undefined,
        destinationTerminalId: undefined,
      }),
      companyId: ids.company1,
    });
    expect(created).toMatchObject({
      routeId: reverse,
      originCityId: ids.cityAdama,
      originTerminalId: ids.terminalAdama,
      destinationCityId: ids.cityAddis,
      destinationTerminalId: ids.terminalAddis,
    });

    const before = await prisma.trip.count();
    // newTrip sends route 1's places (Addis -> Adama): not the return route's.
    expect(
      await errorOf(() =>
        s.create({
          userId: ids.companyAdmin,
          trip: newTrip({ ...at('2027-03-02'), routeId: reverse }),
          companyId: ids.company1,
        }),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        "The trip's cities and terminals come from its route; originCityId, destinationCityId, originTerminalId, destinationTerminalId do not match the route.",
    });
    expect(
      await errorOf(() =>
        s.create({
          userId: ids.companyAdmin,
          trip: newTrip({
            ...at('2027-03-02'),
            destinationTerminalId: ids.terminalAddis,
          }),
          companyId: ids.company1,
        }),
      ),
    ).toMatchObject({
      status: 400,
      message:
        "The trip's cities and terminals come from its route; destinationTerminalId does not match the route.",
    });
    expect(await prisma.trip.count()).toBe(before);
  });

  it('edit: a new route brings its places; places that differ from the route are refused', async () => {
    const trip = await s.create({
      userId: ids.companyAdmin,
      trip: newTrip(at('2027-03-05')),
      companyId: ids.company1,
    });
    const changes = new TripChangesService(prisma, new SeatInventoryService());

    expect(
      await errorOf(() =>
        changes.update(admin1, trip!.id, { originCityId: ids.cityAdama }),
      ),
    ).toMatchObject({ status: 400 });
    expect(
      await errorOf(() =>
        changes.update(admin1, trip!.id, {
          routeId: reverse,
          originTerminalId: ids.terminalAddis,
        }),
      ),
    ).toMatchObject({
      status: 400,
      message:
        "The trip's cities and terminals come from its route; originTerminalId does not match the route.",
    });
    expect(
      await prisma.trip.findUniqueOrThrow({ where: { id: trip!.id } }),
    ).toMatchObject({ routeId: ids.route1, originCityId: ids.cityAddis });

    const moved = await changes.update(admin1, trip!.id, { routeId: reverse });
    expect(moved).toMatchObject({
      routeId: reverse,
      originCityId: ids.cityAdama,
      originTerminalId: ids.terminalAdama,
      destinationCityId: ids.cityAddis,
      destinationTerminalId: ids.terminalAddis,
    });
    // Sending the route's own places is fine.
    expect(
      (
        await changes.update(admin1, trip!.id, {
          originCityId: ids.cityAdama,
          fare: 360,
        })
      ).baseFare,
    ).toBe('360.00');
  });
});
