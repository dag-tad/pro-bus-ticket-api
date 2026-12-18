/**
 * Characterization tests for the bus and route services (PRISMA_MIGRATION_PLAN.md
 * step 4b). The snapshots were recorded with the TypeORM implementation; the Prisma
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
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { BusService } from 'src/bus/bus.service';
import { RouteService } from 'src/route/route.service';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CreateBusModelDTO } from 'src/dto/bus-model.dto';
import { CreateRouteDto, RouteStopDto } from 'src/dto/create-route.dto';
import { SeatCellDTO } from 'src/dto/seat-cell.dto';
import { BusStatus } from 'src/enums/bus-status.enum';
import { BusClass } from 'src/enums/bus-class.enum';
import { FuelType } from 'src/enums/fuel-type.enum';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import { prismaErrorToHttp } from 'src/common/prisma-exception.filter';
import { Reflector } from '@nestjs/core';
import { ACCESS_KEY } from 'src/decorators/access.decorator';
import { BusController } from 'src/bus/bus.controller';
import { companyScopeOf } from 'src/common/company-scope';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

// ---------------------------------------------------------------- services under test

interface Services {
  bus: BusService;
  route: RouteService;
}

// The snapshots were recorded with the TypeORM services (same scenarios, same
// normalization); since step 4b the services run on Prisma.
function buildServices(client: PrismaService): Services {
  return {
    bus: new BusService(client),
    route: new RouteService(client),
  };
}

// ---------------------------------------------------------------- seed + normalization

const ids = {
  admin: randomUUID(),
  company1: randomUUID(),
  company2: randomUUID(),
  cityAddis: randomUUID(),
  cityAdama: randomUUID(),
  cityHawassa: randomUUID(),
  terminalAddis: randomUUID(),
  terminalAdama: randomUUID(),
  terminalHawassa: randomUUID(),
  model1: randomUUID(),
  model2: randomUUID(),
  bus1: randomUUID(),
  bus2: randomUUID(),
  bus3: randomUUID(),
  bus4: randomUUID(),
  route1: randomUUID(),
  route2: randomUUID(),
};
const labelById = new Map<string, string>(
  Object.entries(ids).map(([k, v]) => [v, `<${k}>`]),
);

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 8, 30, 0));
const seededDates = new Set(
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => day(n).toISOString()),
);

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
interface PageResult {
  data: Row[];
  meta: { totalItems: number } & Row;
}
const normPage = (value: unknown) => norm(value) as PageResult;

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

function page(over: Partial<PaginationDto> = {}): PaginationDto {
  return Object.assign(new PaginationDto(), over);
}

const layoutA = [
  [
    { type: 'driver', seatNumber: null },
    { type: 'door', seatNumber: null },
  ],
  [
    { type: 'seat', seatNumber: '1' },
    { type: 'aisle', seatNumber: null },
    { type: 'seat', seatNumber: '2' },
  ],
];
const layoutB = [
  [
    { type: 'seat', seatNumber: '1' },
    { type: 'seat', seatNumber: '2' },
  ],
];
const amenities = {
  tv: true,
  wifi: false,
  restroom: true,
  usbCharging: true,
  ac: true,
  recliningSeats: false,
  readingLight: true,
};

async function seed(prisma: PrismaService): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                       "fanNumber", realm, role, "profilePictureUrl", "createdAt", "updatedAt")
    VALUES (${ids.admin}::uuid, 'Ada', 'Admin', 'ada@example.com', '0911000000', 'hash',
            ARRAY['old-hash'], 'FAN-1', 'SYSTEM', 'SUPER_ADMIN', 'https://img/ada.png',
            ${day(1)}, ${day(1)})`;
  for (const [id, name, lic, n] of [
    [ids.company1, 'Selam Bus', 'LIC-1', 1],
    [ids.company2, 'Sky Bus', 'LIC-2', 2],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                       status, "commissionValue", settings, "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${lic}, ${name}, '0911111111', 'Addis Ababa', 'Addis Ababa',
              'ACTIVE', 7.5, '{"maxSeats":10}'::json, ${day(n)}, ${day(n)})`;
  }
  await prisma.$executeRaw`
    INSERT INTO cities (id, region, "cityName", "createdAt", "updatedAt") VALUES
      (${ids.cityAddis}::uuid, 'Addis Ababa', 'Addis Ababa', ${day(1)}, ${day(1)}),
      (${ids.cityAdama}::uuid, 'Oromia', 'Adama', ${day(2)}, ${day(2)}),
      (${ids.cityHawassa}::uuid, 'Sidama', 'Hawassa', ${day(3)}, ${day(3)})`;
  await prisma.$executeRaw`
    INSERT INTO terminals (id, name, coordinates, "isActive", "cityId", "createdAt", "updatedAt") VALUES
      (${ids.terminalAddis}::uuid, 'Lamberet', '{"lat":9.03,"lng":38.79}'::json, true,
       ${ids.cityAddis}::uuid, ${day(1)}, ${day(1)}),
      (${ids.terminalAdama}::uuid, 'Adama Main', '{"lat":8.54,"lng":39.27}'::json, true,
       ${ids.cityAdama}::uuid, ${day(2)}, ${day(2)}),
      (${ids.terminalHawassa}::uuid, 'Hawassa Station', '{"lat":7.06,"lng":38.48}'::json, true,
       ${ids.cityHawassa}::uuid, ${day(3)}, ${day(3)})`;
  await prisma.$executeRaw`
    INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats", class,
                            "fuelType", "seatLayout", amenities, description, enabled,
                            "createdById", "updatedById", "createdAt", "updatedAt") VALUES
      (${ids.model1}::uuid, 'Coaster', 'Toyota', 2019, 30, 'standard', 'diesel',
       ${JSON.stringify(layoutA)}::json, ${JSON.stringify(amenities)}::json, 'Mid size', true,
       ${ids.admin}::uuid, NULL, ${day(1)}, ${day(1)}),
      (${ids.model2}::uuid, 'Universe', 'Hyundai', 2022, 49, 'vip', NULL,
       NULL, NULL, NULL, true, ${ids.admin}::uuid, ${ids.admin}::uuid, ${day(2)}, ${day(3)})`;
  await prisma.$executeRaw`
    INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                       "seatLayout", "createdById", "updatedById", "createdAt", "updatedAt") VALUES
      (${ids.bus1}::uuid, ${ids.company1}::uuid, ${ids.model1}::uuid, 'AA-1', '101', 'active',
       ${JSON.stringify(layoutA)}::json, ${ids.admin}::uuid, NULL, ${day(1)}, ${day(1)}),
      (${ids.bus2}::uuid, ${ids.company2}::uuid, ${ids.model1}::uuid, 'AA-2', '201', 'active',
       ${JSON.stringify(layoutA)}::json, ${ids.admin}::uuid, NULL, ${day(2)}, ${day(2)}),
      (${ids.bus3}::uuid, ${ids.company1}::uuid, ${ids.model2}::uuid, 'AA-3', '102', 'maintenance',
       NULL, ${ids.admin}::uuid, ${ids.admin}::uuid, ${day(3)}, ${day(4)}),
      (${ids.bus4}::uuid, ${ids.company1}::uuid, ${ids.model1}::uuid, 'AA-4', '103', 'active',
       ${JSON.stringify(layoutA)}::json, ${ids.admin}::uuid, NULL, ${day(4)}, ${day(4)})`;
  const stops1 = [
    {
      cityId: ids.cityHawassa,
      cityName: 'Hawassa',
      stopOrder: 1,
      distanceFromOrigin: 50,
    },
  ];
  await prisma.$executeRaw`
    INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                        "destinationTerminalId", description, distance, price, stops, "isActive",
                        "estimatedDurationMinutes", "createdById", "updatedById",
                        "createdAt", "updatedAt") VALUES
      (${ids.route1}::uuid, ${ids.company1}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
       ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 'Express', 100, 350.5,
       ${JSON.stringify(stops1)}::json, true, 120, ${ids.admin}::uuid, NULL, ${day(5)}, ${day(5)}),
      (${ids.route2}::uuid, ${ids.company2}::uuid, ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid,
       ${ids.cityHawassa}::uuid, ${ids.terminalHawassa}::uuid, NULL, 180, 100,
       '[]'::json, false, 200, ${ids.admin}::uuid, ${ids.admin}::uuid, ${day(6)}, ${day(7)})`;
}

// ---------------------------------------------------------------- setup

let prisma: PrismaService;
let s: Services;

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
  s = buildServices(prisma);
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

const busSubset = async (id: string) =>
  norm(
    await prisma.bus.findUnique({
      where: { id },
      select: {
        plateNumber: true,
        busNumber: true,
        busModelId: true,
        seatLayout: true,
      },
    }),
  );

// ---------------------------------------------------------------- bus: reads

describe('BusService reads', () => {
  it('findAllBusses: defaults, every company', async () => {
    expect(norm(await s.bus.findAllBusses(page()))).toMatchSnapshot();
  });

  it('findAllBusses: one company, plateNumber ASC, page 2', async () => {
    expect(
      norm(
        await s.bus.findAllBusses(
          page({ page: 2, limit: 1, sortBy: 'plateNumber', sortOrder: 'ASC' }),
          ids.company1,
        ),
      ),
    ).toMatchSnapshot();
  });

  it('findAllModels: defaults', async () => {
    expect(norm(await s.bus.findAllModels(page()))).toMatchSnapshot();
  });

  it('getBusById: found and not found', async () => {
    expect(norm(await s.bus.getBusById(ids.bus3))).toMatchSnapshot();
    expect(await s.bus.getBusById(randomUUID())).toBeNull();
  });

  it('getBusModelById: found and not found', async () => {
    expect(norm(await s.bus.getBusModelById(ids.model1))).toMatchSnapshot();
    expect(await s.bus.getBusModelById(randomUUID())).toBeNull();
  });
});

// ---------------------------------------------------------------- route: reads

describe('RouteService reads', () => {
  it('getRoutes: defaults', async () => {
    expect(norm(await s.route.getRoutes(page()))).toMatchSnapshot();
  });

  it('getRoutes: distance ASC, page 2', async () => {
    expect(
      norm(
        await s.route.getRoutes(
          page({ page: 2, limit: 1, sortBy: 'distance', sortOrder: 'ASC' }),
        ),
      ),
    ).toMatchSnapshot();
  });

  it('countRoutes: active routes only', async () => {
    expect(await s.route.countRoutes()).toBe(1);
  });

  it('getRouteDetail: stops resolved through cities; empty stops; not found', async () => {
    expect(norm(await s.route.getRouteDetail(ids.route1))).toMatchSnapshot();
    expect(norm(await s.route.getRouteDetail(ids.route2))).toMatchSnapshot();
    expect(
      await errorOf(() => s.route.getRouteDetail(randomUUID())),
    ).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- bus: writes

describe('BusService writes', () => {
  it('create: returns the bus with model and company', async () => {
    const created = await s.bus.create({
      userId: ids.admin,
      companyId: ids.company2,
      bus: {
        busModelId: ids.model2,
        plateNumber: 'AA-7',
        busNumber: '202',
        seatLayout: layoutB as never,
      },
    });
    expect(norm(created)).toMatchSnapshot();
  });

  it('create: errors and the missing user id', async () => {
    const bus = {
      busModelId: ids.model1,
      plateNumber: 'AA-1',
      busNumber: '999',
      seatLayout: layoutB as never,
    };
    expect(
      await errorOf(() =>
        s.bus.create({ userId: ids.admin, companyId: ids.company1, bus }),
      ),
    ).toMatchSnapshot();
    expect(
      await errorOf(() =>
        s.bus.create({ userId: ids.admin, companyId: randomUUID(), bus }),
      ),
    ).toMatchSnapshot();
    expect(
      await errorOf(() =>
        s.bus.create({ userId: randomUUID(), companyId: ids.company1, bus }),
      ),
    ).toMatchSnapshot();
    expect(
      await s.bus.create({ userId: '', companyId: ids.company1, bus }),
    ).toBeUndefined();
  });

  it('update: applyForAll changes every company bus of the old model', async () => {
    const updated = await s.bus.update({
      id: ids.bus1,
      userId: ids.admin,
      companyId: ids.company1,
      bus: {
        busModelId: ids.model2,
        plateNumber: 'AA-1X',
        busNumber: '101X',
        seatLayout: layoutB as never,
        applyForAll: true,
      },
    });
    expect(norm(updated)).toMatchSnapshot();
    expect({
      bus4: await busSubset(ids.bus4),
      bus2OtherCompany: await busSubset(ids.bus2),
      bus3OtherModel: await busSubset(ids.bus3),
    }).toMatchSnapshot();
  });

  it('update: one bus only', async () => {
    const updated = await s.bus.update({
      id: ids.bus3,
      userId: ids.admin,
      companyId: ids.company1,
      bus: {
        busModelId: ids.model1,
        plateNumber: 'AA-3',
        busNumber: '102B',
        seatLayout: layoutA as never,
        applyForAll: false,
      },
    });
    expect(norm(updated)).toMatchSnapshot();
    expect(await busSubset(ids.bus4)).toMatchSnapshot();
  });

  it('update: errors', async () => {
    const bus = {
      busModelId: ids.model1,
      plateNumber: 'AA-3',
      busNumber: '102',
      seatLayout: layoutA as never,
      applyForAll: false,
    };
    for (const args of [
      { id: ids.bus3, userId: randomUUID(), companyId: ids.company1 },
      { id: randomUUID(), userId: ids.admin, companyId: ids.company1 },
      { id: ids.bus3, userId: ids.admin, companyId: randomUUID() },
    ]) {
      expect(
        await errorOf(() => s.bus.update({ ...args, bus })),
      ).toMatchSnapshot();
    }
  });

  it('duplicateBus: copies the source (including its bus number)', async () => {
    // Since F16b the copy stays in the source's company (bus2 is company2's).
    const dup = await s.bus.duplicateBus({
      userId: ids.admin,
      companyId: ids.company2,
      bus: {
        busId: ids.bus2,
        plateNumber: 'AA-9',
        busNumber: '900',
        companyId: ids.company1,
      },
    });
    expect(norm(dup)).toMatchSnapshot();
  });

  it('duplicateBus: errors and the missing source id', async () => {
    const base = {
      busId: ids.bus2,
      plateNumber: 'AA-10',
      busNumber: '901',
      companyId: ids.company1,
    };
    for (const [userId, companyId, bus] of [
      ['', ids.company2, base],
      [randomUUID(), ids.company2, base],
      [ids.admin, randomUUID(), base],
      [ids.admin, ids.company2, { ...base, busId: randomUUID() }],
      [ids.admin, ids.company2, { ...base, plateNumber: 'AA-2' }],
      [ids.admin, ids.company2, { ...base, busNumber: '201' }],
    ] as const) {
      expect(
        await errorOf(() => s.bus.duplicateBus({ userId, companyId, bus })),
      ).toMatchSnapshot();
    }
    expect(
      await s.bus.duplicateBus({
        userId: ids.admin,
        companyId: ids.company1,
        bus: { ...base, busId: undefined },
      }),
    ).toBeUndefined();
  });

  it('createBusModel: returns the saved model with its creator', async () => {
    const dto: CreateBusModelDTO & { description: string } = {
      manufacturer: 'Yutong',
      model: 'ZK6122',
      yearOfManufacture: 2024,
      totalSeats: 51,
      amenities,
      class: BusClass.LEXURY,
      fuelType: FuelType.DIESEL,
      seatLayout: layoutB as never,
      description: 'Long distance',
    };
    expect(norm(await s.bus.createBusModel(dto, ids.admin))).toMatchSnapshot();
  });

  it('createBusModel: errors', async () => {
    const dto = {
      manufacturer: 'Toyota',
      model: 'Coaster',
      yearOfManufacture: 2020,
      totalSeats: 30,
    } as CreateBusModelDTO;
    expect(
      await errorOf(() => s.bus.createBusModel(dto, ids.admin)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() =>
        s.bus.createBusModel({ ...dto, model: 'New' }, randomUUID()),
      ),
    ).toMatchSnapshot();
  });

  it('updateBusModel: partial update, returns the model', async () => {
    const dto = {
      totalSeats: 45,
      description: 'Refitted',
    } as unknown as CreateBusModelDTO;
    expect(
      norm(await s.bus.updateBusModel(ids.model2, dto, ids.admin)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.bus.updateBusModel(randomUUID(), dto, ids.admin)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.bus.updateBusModel(ids.model2, dto, randomUUID())),
    ).toMatchSnapshot();
  });

  it('toggleBusModelStatus: flips enabled; errors', async () => {
    expect(
      norm(await s.bus.toggleBusModelStatus(ids.model1, ids.admin)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.bus.toggleBusModelStatus(randomUUID(), ids.admin)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.bus.toggleBusModelStatus(ids.model1, randomUUID())),
    ).toMatchSnapshot();
  });

  it('toggleBusStatus: sets the status; errors', async () => {
    expect(
      norm(await s.bus.toggleBusStatus(ids.bus4, ids.admin, BusStatus.RETIRED)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() =>
        s.bus.toggleBusStatus(randomUUID(), ids.admin, BusStatus.ACTIVE),
      ),
    ).toMatchSnapshot();
    expect(
      await errorOf(() =>
        s.bus.toggleBusStatus(ids.bus4, randomUUID(), BusStatus.ACTIVE),
      ),
    ).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- route: writes

const newRoute = (over: Partial<CreateRouteDto> = {}): CreateRouteDto => ({
  origin: ids.cityAdama,
  destination: ids.cityAddis,
  originTerminalId: ids.terminalAdama,
  destinationTerminalId: ids.terminalAddis,
  description: 'Return',
  distance: 100,
  duration: 90,
  fare: 250,
  stops: [{ cityName: 'Mojo', distanceFromOrigin: 30 }],
  ...over,
});

describe('RouteService writes', () => {
  let createdId: string;

  it('create: returns the saved route', async () => {
    const created = (await s.route.create({
      userId: ids.admin,
      companyId: ids.company1,
      route: newRoute(),
    })) as { id: string };
    createdId = created.id;
    expect(norm(created)).toMatchSnapshot();
  });

  it('getRouteDetail: stops saved by create have no cityId', async () => {
    expect(
      await errorOf(async () =>
        expect(norm(await s.route.getRouteDetail(createdId))).toMatchSnapshot(),
      ),
    ).toMatchSnapshot();
  });

  it('create: rejections are thrown with their status (F24)', async () => {
    expect(
      await errorOf(() =>
        s.route.create({
          userId: ids.admin,
          companyId: ids.company1,
          route: newRoute({
            origin: ids.cityAddis,
            destination: ids.cityAdama,
          }),
        }),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'Route already exists',
    });
    expect(
      await errorOf(() =>
        s.route.create({
          userId: randomUUID(),
          companyId: ids.company1,
          route: newRoute(),
        }),
      ),
    ).toEqual({
      error: 'UnauthorizedException',
      status: 401,
      message: 'Your session is no longer valid. Please log in again.',
    });
    expect(
      await s.route.create({
        userId: '',
        companyId: ids.company1,
        route: newRoute(),
      }),
    ).toBeUndefined();
  });

  it('create: a database error is thrown as it is; the filter makes it a 400 (F24)', async () => {
    let thrown: unknown;
    try {
      await s.route.create({
        userId: ids.admin,
        companyId: ids.company1,
        route: newRoute({
          origin: ids.cityHawassa,
          originTerminalId: randomUUID(),
        }),
      });
    } catch (e) {
      thrown = e;
    }
    // an unknown terminal: foreign key violation
    expect(thrown).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    const known = thrown as Prisma.PrismaClientKnownRequestError;
    expect(known.code).toBe('P2003');
    const http = prismaErrorToHttp(known)!;
    expect([http.getStatus(), http.message]).toEqual([
      400,
      'A referenced record does not exist.',
    ]);
  });

  it('update: returns the route; terminals and company are not changed', async () => {
    const updated = await s.route.update({
      userId: ids.admin,
      id: ids.route2,
      route: newRoute({
        origin: ids.cityHawassa,
        destination: ids.cityAdama,
        originTerminalId: ids.terminalAddis,
        fare: 120.25,
        description: undefined,
        stops: [],
      }),
    });
    expect(norm(updated)).toMatchSnapshot();
  });

  it('update: rejections are thrown with their status (F24)', async () => {
    expect(
      await errorOf(() =>
        s.route.update({
          userId: ids.admin,
          id: randomUUID(),
          route: newRoute(),
        }),
      ),
    ).toEqual({
      error: 'NotFoundException',
      status: 404,
      message: 'Route not found',
    });
    expect(
      await errorOf(() =>
        s.route.update({
          userId: randomUUID(),
          id: ids.route2,
          route: newRoute(),
        }),
      ),
    ).toEqual({
      error: 'UnauthorizedException',
      status: 401,
      message: 'Your session is no longer valid. Please log in again.',
    });
    expect(
      await s.route.update({ userId: '', id: ids.route2, route: newRoute() }),
    ).toBeUndefined();
  });

  it('toggleRouteStatus: flips isActive; errors', async () => {
    expect(
      norm(await s.route.toggleRouteStatus(ids.route1, ids.admin)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.route.toggleRouteStatus(randomUUID(), ids.admin)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.route.toggleRouteStatus(ids.route1, randomUUID())),
    ).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- intentional changes

describe('Changes made during the Prisma port (step 4b)', () => {
  it('bus search works on plate and bus number (TypeORM searched a missing column: 500)', async () => {
    const byPlate = normPage(
      await s.bus.findAllBusses(page({ search: 'aa-1x' })),
    );
    expect(byPlate.data.map((b) => b.id)).toEqual(['<bus1>']);
    const byNumber = normPage(
      await s.bus.findAllBusses(page({ search: '102B' }), ids.company1),
    );
    expect(byNumber.data.map((b) => b.id)).toEqual(['<bus3>']);
    expect(byNumber.meta.totalItems).toBe(1);
  });

  it('bus model search works on model and manufacturer (was a 500)', async () => {
    const result = normPage(
      await s.bus.findAllModels(page({ search: 'HYUND' })),
    );
    expect(result.data.map((m) => m.model)).toEqual(['Universe']);
    const byModel = normPage(
      await s.bus.findAllModels(page({ search: 'zk61' })),
    );
    expect(byModel.data.map((m) => m.model)).toEqual(['ZK6122']);
  });

  it('route search works on origin and destination city names (was a 500)', async () => {
    const hawassa = normPage(
      await s.route.getRoutes(page({ search: 'hawas' })),
    );
    expect(hawassa.data.map((r) => r.id)).toEqual(['<route2>']);
    const adama = normPage(await s.route.getRoutes(page({ search: 'ADAMA' })));
    expect(adama.meta.totalItems).toBe(3);
  });

  it('unknown sortBy is 400 (TypeORM put it into the SQL and failed with 500)', async () => {
    const bad = page({ sortBy: 'createdAt; DROP TABLE buses' });
    for (const call of [
      () => s.bus.findAllBusses(bad),
      () => s.bus.findAllModels(bad),
      () => s.route.getRoutes(bad),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        error: 'BadRequestException',
        status: 400,
      });
    }
  });

  it('bus lists and new models do not return user secrets (audit F13 / D7)', async () => {
    const list = await s.bus.findAllBusses(page());
    const created = await s.bus.createBusModel(
      {
        manufacturer: 'Golden Dragon',
        model: 'XML6127',
        yearOfManufacture: 2023,
        totalSeats: 53,
      } as CreateBusModelDTO,
      ids.admin,
    );
    for (const user of [
      ...list.data.map((b) => b.createdBy),
      created.createdBy,
    ]) {
      expect(user.id).toBe(ids.admin);
      expect(user).not.toHaveProperty('password');
      expect(user).not.toHaveProperty('passwordHistory');
      expect(user).not.toHaveProperty('fanNumber');
    }
  });

  it('bus model bodies cannot set columns outside the DTO; extra keys are ignored', async () => {
    const injectedId = randomUUID();
    const created = await s.bus.createBusModel(
      {
        manufacturer: 'King Long',
        model: 'XMQ6129',
        yearOfManufacture: 2021,
        totalSeats: 49,
        id: injectedId,
        enabled: false,
        updatedById: ids.admin,
      } as unknown as CreateBusModelDTO,
      ids.admin,
    );
    expect(created.id).not.toBe(injectedId);
    expect(created.enabled).toBe(true);
    expect(created.updatedById).toBeNull();

    // The edit form sends the id and every form field; TypeORM failed with a 500
    // on keys that are not columns.
    const updated = await s.bus.updateBusModel(
      created.id,
      {
        id: created.id,
        totalSeats: 50,
        enabled: false,
        notAColumn: 'x',
      } as unknown as CreateBusModelDTO,
      ids.admin,
    );
    expect(updated).toMatchObject({
      id: created.id,
      totalSeats: 50,
      enabled: true,
      updatedById: ids.admin,
    });
  });

  it('update without a company id keeps applyForAll inside the bus company', async () => {
    // TypeORM ignored the missing filter and updated this model's buses in every company.
    await s.bus.update({
      id: ids.bus2,
      userId: ids.admin,
      companyId: null,
      bus: {
        busModelId: ids.model1,
        plateNumber: 'AA-2',
        busNumber: '201',
        seatLayout: layoutB as never,
        applyForAll: true,
      },
    });
    expect(await busSubset(ids.bus2)).toMatchObject({ seatLayout: layoutB });
    const bus3 = (await busSubset(ids.bus3)) as Row;
    expect(bus3.busModelId).toBe('<model1>');
    expect(bus3.seatLayout).not.toEqual(layoutB);
  });

  it('request DTO instances are stored as plain JSON', async () => {
    const cell = Object.assign(new SeatCellDTO(), {
      type: 'seat',
      seatNumber: '1',
    });
    const stop = Object.assign(new RouteStopDto(), {
      cityName: 'Ziway',
      distanceFromOrigin: 160,
    });
    const bus = await s.bus.create({
      userId: ids.admin,
      companyId: ids.company1,
      bus: {
        busModelId: ids.model1,
        plateNumber: 'AA-20',
        busNumber: '120',
        seatLayout: [[cell]],
      },
    });
    expect(bus?.seatLayout).toEqual([[{ type: 'seat', seatNumber: '1' }]]);
    const route = (await s.route.create({
      userId: ids.admin,
      companyId: ids.company1,
      route: {
        ...newRoute({ origin: ids.cityAddis, destination: ids.cityHawassa }),
        stops: [stop],
      },
    })) as { stops: unknown };
    expect(route.stops).toEqual([
      { cityName: 'Ziway', distanceFromOrigin: 160 },
    ]);
  });

  it('routes without stops, coordinates or creator no longer fail with a 500', async () => {
    const terminal = randomUUID();
    const route = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO terminals (id, name, "isActive", "cityId", "createdAt", "updatedAt")
      VALUES (${terminal}::uuid, 'No GPS', true, ${ids.cityHawassa}::uuid, ${day(8)}, ${day(8)})`;
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                          "destinationTerminalId", distance, price, stops, "createdAt", "updatedAt")
      VALUES (${route}::uuid, ${ids.company1}::uuid, ${ids.cityHawassa}::uuid, ${terminal}::uuid,
              ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid, 270, 400, NULL,
              ${day(9)}, ${day(9)})`;

    const detail = await s.route.getRouteDetail(route);
    expect(detail.stops).toEqual([]);
    expect(detail.originTerminal).toEqual({
      id: terminal,
      name: 'No GPS',
      latitude: undefined,
      longitude: undefined,
    });
    expect(detail.price).toBe('400.00');

    const list = await s.route.getRoutes(page({ search: 'hawassa' }));
    expect(list.data.find((r) => r.id === route)?.stops).toEqual([]);
  });
});

// ---------------------------------------------------------------- F16b

describe('F16b: a company admin reaches only their own company buses', () => {
  // bus1, bus3, bus4 belong to company1; bus2 to company2.
  it('detail: own bus found, other company bus not found; a super admin sees both', async () => {
    expect((await s.bus.getBusById(ids.bus4, ids.company1))?.id).toBe(ids.bus4);
    expect(await s.bus.getBusById(ids.bus2, ids.company1)).toBeNull();
    expect((await s.bus.getBusById(ids.bus2, null))?.id).toBe(ids.bus2);
  });

  it('update of another company bus is 404 and changes nothing', async () => {
    const before = await busSubset(ids.bus2);
    expect(
      await errorOf(() =>
        s.bus.update({
          id: ids.bus2,
          userId: ids.admin,
          companyId: ids.company1,
          bus: {
            busModelId: ids.model2,
            plateNumber: 'HIJACK',
            busNumber: '666',
            seatLayout: layoutB as never,
            applyForAll: true,
          },
        }),
      ),
    ).toMatchObject({ status: 404, message: 'Bus not found' });
    expect(await busSubset(ids.bus2)).toEqual(before);
  });

  it('status of another company bus is 404 and changes nothing', async () => {
    const status = async () =>
      (
        await prisma.bus.findUniqueOrThrow({
          where: { id: ids.bus2 },
          select: { status: true },
        })
      ).status;
    const before = await status();
    expect(
      await errorOf(() =>
        s.bus.toggleBusStatus(
          ids.bus2,
          ids.admin,
          BusStatus.RETIRED,
          ids.company1,
        ),
      ),
    ).toMatchObject({ status: 404 });
    expect(await status()).toBe(before);
  });

  it('duplicate: another company bus is not a source; without a company the copy joins the source company', async () => {
    expect(
      await errorOf(() =>
        s.bus.duplicateBus({
          userId: ids.admin,
          companyId: ids.company1,
          bus: { busId: ids.bus2, plateNumber: 'AA-21', busNumber: '921' },
        }),
      ),
    ).toMatchObject({ status: 404, message: 'Source bus not found.' });

    const copy = await s.bus.duplicateBus({
      userId: ids.admin,
      companyId: null as unknown as string,
      bus: { busId: ids.bus2, plateNumber: 'AA-22', busNumber: '922' },
    });
    expect(copy?.companyId).toBe(ids.company2);
  });

  it('bus model writes need a super admin; reads stay open to company admins', () => {
    const reflector = new Reflector();
    const rule = (name: string) =>
      reflector.get<unknown>(
        ACCESS_KEY,
        Object.getOwnPropertyDescriptor(BusController.prototype, name)
          ?.value as (...args: never[]) => unknown,
      );
    for (const name of [
      'createBusModel',
      'updateBusModel',
      'toggleBusModelStatus',
    ]) {
      expect({ name, rule: rule(name) }).toEqual({
        name,
        rule: { realms: ['SYSTEM'], roles: ['SUPER_ADMIN'], mode: 'AND' },
      });
    }
    for (const name of ['findAll', 'getBusModelById']) {
      expect(rule(name)).toMatchObject({
        roles: ['SUPER_ADMIN', 'COMPANY_ADMIN'],
      });
    }
  });
});

describe('companyScopeOf', () => {
  it('super admin: every company; company staff: their own; staff without a company: 403', () => {
    expect(companyScopeOf({ role: 'SUPER_ADMIN', realm: 'SYSTEM' })).toBeNull();
    expect(
      companyScopeOf({
        role: 'COMPANY_ADMIN',
        realm: 'TRANSPORT_COMPANY',
        companyId: ids.company1,
      }),
    ).toBe(ids.company1);
    expect(() =>
      companyScopeOf({ role: 'COMPANY_ADMIN', realm: 'SYSTEM' }),
    ).toThrow('Your account is not linked to a company.');
    expect(() =>
      companyScopeOf({ role: 'SUPER_ADMIN', realm: 'TRANSPORT_COMPANY' }),
    ).toThrow('Your account is not linked to a company.');
  });
});

// ---------------------------------------------------------------- F16d

describe('F16d: a company admin reaches only their own company routes', () => {
  // route1 (Addis -> Adama) belongs to company1, route2 (Adama -> Hawassa) to company2.
  const routeRow = (id: string) =>
    prisma.route.findUniqueOrThrow({
      where: { id },
      select: { isActive: true, price: true, description: true },
    });

  it('list, count and detail cover the own company only; a super admin sees all', async () => {
    const ids1 = (
      await s.route.getRoutes(page({ limit: 50 }), ids.company1)
    ).data.map((r) => r.id);
    expect(ids1).toContain(ids.route1);
    expect(ids1).not.toContain(ids.route2);
    const all = (await s.route.getRoutes(page({ limit: 50 }), null)).data.map(
      (r) => r.id,
    );
    expect(all).toEqual(expect.arrayContaining([ids.route1, ids.route2]));
    // A search for Hawassa does not reach company2's Adama -> Hawassa route.
    expect(
      (
        await s.route.getRoutes(page({ search: 'hawas' }), ids.company1)
      ).data.map((r) => r.id),
    ).not.toContain(ids.route2);

    const active = await prisma.route.count({
      where: { isActive: true, companyId: ids.company1 },
    });
    expect(await s.route.countRoutes(ids.company1)).toBe(active);

    expect(
      await errorOf(() => s.route.getRouteDetail(ids.route2, ids.company1)),
    ).toMatchObject({ status: 404 });
    expect((await s.route.getRouteDetail(ids.route2, null)).id).toBe(
      ids.route2,
    );
  });

  it('update and status of another company route change nothing', async () => {
    const before = await routeRow(ids.route2);
    expect(
      await errorOf(() =>
        s.route.update({
          userId: ids.admin,
          id: ids.route2,
          companyId: ids.company1,
          route: newRoute({ description: 'HIJACK', fare: 1 }),
        }),
      ),
    ).toMatchObject({ status: 404, message: 'Route not found' });
    expect(
      await errorOf(() =>
        s.route.toggleRouteStatus(ids.route2, ids.admin, ids.company1),
      ),
    ).toMatchObject({ status: 404 });
    expect(await routeRow(ids.route2)).toEqual(before);
  });

  it('the duplicate check is per company: another company may run the same city pair', async () => {
    // company1 already has Addis -> Adama (route1).
    expect(
      await errorOf(() =>
        s.route.create({
          userId: ids.admin,
          companyId: ids.company1,
          route: newRoute({
            origin: ids.cityAddis,
            destination: ids.cityAdama,
          }),
        }),
      ),
    ).toMatchObject({ status: 409, message: 'Route already exists' });
    const created = (await s.route.create({
      userId: ids.admin,
      companyId: ids.company2,
      route: newRoute({
        origin: ids.cityAddis,
        destination: ids.cityAdama,
        originTerminalId: ids.terminalAddis,
        destinationTerminalId: ids.terminalAdama,
      }),
    })) as { id: string; companyId: string };
    expect(created.companyId).toBe(ids.company2);
    await prisma.route.delete({ where: { id: created.id } });
  });
});
