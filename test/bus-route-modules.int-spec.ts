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
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BusService, seatLayoutProblem } from 'src/bus/bus.service';
import {
  RouteService,
  assertRouteTakesNewTrips,
} from 'src/route/route.service';
import { RouteController } from 'src/route/route.controller';
import { RouteListQueryDto } from 'src/dto/route-list-query.dto';
import { UpdateRouteStatusDto } from 'src/dto/update-route-status.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { BusModelListQueryDto } from 'src/dto/bus-model-list-query.dto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateBusModelDTO } from 'src/dto/bus-model.dto';
import { UpdateBusModelStatusDto } from 'src/dto/update-bus-model-status.dto';
import { CreateRouteDto, RouteStopDto } from 'src/dto/create-route.dto';
import { SeatCellDTO } from 'src/dto/seat-cell.dto';
import { DuplicateBusDTO } from 'src/dto/duplicate-bus.dto';
import { UpdateBusDTO } from 'src/dto/update-bus.dto';
import { UpdateBusStatusDto } from 'src/dto/update-bus-status.dto';
import { BusListQueryDto } from 'src/dto/bus-list-query.dto';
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
/** Model 1's grid with other seat numbers. */
const layoutA2 = [
  [
    { type: 'driver', seatNumber: null },
    { type: 'door', seatNumber: null },
  ],
  [
    { type: 'seat', seatNumber: '1A' },
    { type: 'aisle', seatNumber: null },
    { type: 'seat', seatNumber: '1B' },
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

  it("duplicateBus: copies the source's model and layout, with the entered bus number (decisions 2026-12-26)", async () => {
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
      totalSeats: 2, // layoutB's seats: the count must match the layout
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
    // Back to enabled: an inactive model takes no new buses (decisions
    // 2026-12-25), and later tests register buses on it.
    expect(
      (await s.bus.toggleBusModelStatus(ids.model1, ids.admin))?.enabled,
    ).toBe(true);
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

  it('getRouteDetail: stops saved by create keep their city name (no cityId)', async () => {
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

  it('update: returns the route; terminals are saved, the company is not changed', async () => {
    const updated = await s.route.update({
      userId: ids.admin,
      id: ids.route2,
      route: newRoute({
        origin: ids.cityHawassa,
        destination: ids.cityAdama,
        originTerminalId: ids.terminalHawassa,
        destinationTerminalId: ids.terminalAdama,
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

  it('route search works on city names, and on stops (was a 500)', async () => {
    const hawassa = normPage(
      await s.route.getRoutes(page({ search: 'hawas' })),
    );
    // route2 ends in Hawassa; route1 stops there.
    expect(hawassa.data.map((r) => r.id)).toEqual(['<route2>', '<route1>']);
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
        seatLayout: layoutA2 as never,
        applyForAll: true,
      },
    });
    expect(await busSubset(ids.bus2)).toMatchObject({
      seatLayout: norm(layoutA2),
    });
    const bus3 = (await busSubset(ids.bus3)) as Row;
    expect(bus3.busModelId).toBe('<model1>');
    expect(bus3.seatLayout).not.toEqual(norm(layoutA2));
  });

  it('request DTO instances are stored as plain JSON', async () => {
    // Model 1's grid, as DTO instances.
    const cells = layoutA.map((row) =>
      row.map((cell) => Object.assign(new SeatCellDTO(), cell)),
    );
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
        seatLayout: cells as never,
      },
    });
    expect(bus?.seatLayout).toEqual(layoutA);
    const route = (await s.route.create({
      userId: ids.admin,
      companyId: ids.company1,
      route: {
        ...newRoute({
          origin: ids.cityAddis,
          destination: ids.cityHawassa,
          originTerminalId: ids.terminalAddis,
          destinationTerminalId: ids.terminalHawassa,
        }),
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

// ---------------------------------------------------------------- bus models page

describe('Bus models page: class and fuel filters, year search, catalogue summary', () => {
  // Their own manufacturer, so the other tests' models do not change the filtered lists.
  const maker = 'Filtermaker';
  const made: string[] = [];

  beforeAll(async () => {
    for (const [model, manufacturer, year, seats, cls, fuel, enabled] of [
      ['FM-1', maker, 2011, 20, 'vip', 'electric', true],
      ['FM-2', ` ${maker.toUpperCase()} `, 2012, 60, 'vip', 'diesel', false],
      ['FM-3', maker, 2012, 41, 'sleeper', null, true],
    ] as const) {
      const row = await prisma.busModel.create({
        data: {
          model,
          manufacturer,
          yearOfManufacture: year,
          totalSeats: seats,
          class: cls,
          fuelType: fuel,
          enabled,
          createdById: ids.admin,
        },
      });
      made.push(row.id);
    }
  });

  afterAll(async () => {
    await prisma.busModel.deleteMany({ where: { id: { in: made } } });
  });

  const models = async (over: Partial<BusModelListQueryDto>) =>
    (
      await s.bus.findAllModels(
        Object.assign(new BusModelListQueryDto(), { limit: 50 }, over),
      )
    ).data
      .map((m) => m.model)
      .sort();

  it('class and fuel type filter the list, alone and with a search', async () => {
    expect(await models({ search: maker, class: BusClass.VIP })).toEqual([
      'FM-1',
      'FM-2',
    ]);
    expect(
      await models({
        search: maker,
        class: BusClass.VIP,
        fuelType: FuelType.DIESEL,
      }),
    ).toEqual(['FM-2']);
    expect(await models({ fuelType: FuelType.ELECTRIC })).toEqual(
      expect.arrayContaining(['FM-1']),
    );
    expect(await models({ class: BusClass.SLEEPER })).toContain('FM-3');
    expect(await models({ class: BusClass.SLEEPER })).not.toContain('FM-1');
  });

  it('a whole number up to four digits also matches the year of manufacture', async () => {
    expect(await models({ search: '2012' })).toEqual(['FM-2', 'FM-3']);
    // Not a year: still searched as text only.
    expect(await models({ search: '20123' })).toEqual([]);
  });

  it('the summary counts every model, matching the table', async () => {
    const rows = await prisma.busModel.findMany();
    const seats = rows.map((r) => r.totalSeats);
    const countBy = <K extends string>(
      key: (r: (typeof rows)[number]) => K | null,
    ) =>
      rows.reduce<Record<string, number>>((acc, r) => {
        const k = key(r) ?? 'unspecified';
        acc[k] = (acc[k] ?? 0) + 1;
        return acc;
      }, {});

    const stats = await s.bus.busModelStats();
    expect(stats).toEqual({
      totalModels: rows.length,
      enabledModels: rows.filter((r) => r.enabled).length,
      manufacturers: new Set(
        rows.map((r) => r.manufacturer.trim().toLowerCase()),
      ).size,
      seats: {
        average: Math.round(seats.reduce((a, b) => a + b, 0) / seats.length),
        min: Math.min(...seats),
        max: Math.max(...seats),
      },
      byClass: {
        standard: 0,
        vip: 0,
        lexury: 0,
        sleeper: 0,
        unspecified: 0,
        ...countBy((r) => r.class),
      },
      byFuel: {
        diesel: 0,
        petrol: 0,
        electric: 0,
        hybrid: 0,
        unspecified: 0,
        ...countBy((r) => r.fuelType),
      },
    });
    // " FILTERMAKER " and "Filtermaker" are one manufacturer.
    expect(
      rows.filter((r) => r.manufacturer.trim().toLowerCase() === 'filtermaker'),
    ).toHaveLength(3);
  });

  it('the query accepts only the known class and fuel values', async () => {
    const errors = async (query: object) =>
      (
        await validate(plainToInstance(BusModelListQueryDto, query), {
          whitelist: true,
        })
      ).map((e) => e.property);
    expect(await errors({ class: 'lexury', fuelType: 'hybrid' })).toEqual([]);
    expect(await errors({ class: 'luxury', fuelType: 'gas' })).toEqual([
      'class',
      'fuelType',
    ]);
  });

  it('the global validation pipe keeps the class and fuel filters on the list query', async () => {
    // The settings configureApp gives every instance: whitelist drops any query
    // field the DTO does not declare, which is how an older build ignored them.
    const pipe = new ValidationPipe({
      transform: true,
      whitelist: true,
      transformOptions: { enableImplicitConversion: true },
      forbidNonWhitelisted: false,
    });
    const query = (await pipe.transform(
      { page: '1', limit: '20', class: 'vip', fuelType: 'diesel', other: 'x' },
      { type: 'query', metatype: BusModelListQueryDto },
    )) as BusModelListQueryDto & { other?: string };
    expect(query).toMatchObject({
      class: 'vip',
      fuelType: 'diesel',
      page: 1,
      limit: 20,
    });
    expect(query.other).toBeUndefined();
  });

  it('the summary is for a super admin and is routed before model/:id', () => {
    const rule = new Reflector().get<unknown>(
      ACCESS_KEY,
      Object.getOwnPropertyDescriptor(BusController.prototype, 'busModelStats')
        ?.value as (...args: never[]) => unknown,
    );
    expect(rule).toEqual({
      realms: ['SYSTEM'],
      roles: ['SUPER_ADMIN'],
      mode: 'AND',
    });
    const order = Object.getOwnPropertyNames(BusController.prototype);
    expect(order.indexOf('busModelStats')).toBeLessThan(
      order.indexOf('getBusModelById'),
    );
  });
});

describe('Bus model detail page: which companies run a model', () => {
  let modelId: string;
  const busIds: string[] = [];

  beforeAll(async () => {
    const model = await prisma.busModel.create({
      data: {
        model: 'UsageModel',
        manufacturer: 'Usagemaker',
        yearOfManufacture: 2024,
        totalSeats: 2,
        createdById: ids.admin,
      },
    });
    modelId = model.id;
    for (const [companyId, status, plate] of [
      [ids.company2, 'active', 'US-1'],
      [ids.company2, 'active', 'US-2'],
      [ids.company2, 'retired', 'US-3'],
      [ids.company1, 'active', 'US-4'],
      [ids.company1, 'maintenance', 'US-5'],
    ] as const) {
      const bus = await prisma.bus.create({
        data: {
          companyId,
          busModelId: modelId,
          plateNumber: plate,
          busNumber: plate,
          status,
          createdById: ids.admin,
        },
      });
      busIds.push(bus.id);
    }
  });

  afterAll(async () => {
    await prisma.bus.deleteMany({ where: { id: { in: busIds } } });
    await prisma.busModel.delete({ where: { id: modelId } });
  });

  it('counts active and all buses per company, most active first', async () => {
    expect(norm(await s.bus.busModelUsage(modelId))).toEqual({
      activeBuses: 3,
      totalBuses: 5,
      operators: [
        {
          companyId: '<company2>',
          name: 'Sky Bus',
          city: 'Addis Ababa',
          region: 'Addis Ababa',
          companyStatus: 'ACTIVE',
          activeBuses: 2,
          totalBuses: 3,
        },
        {
          companyId: '<company1>',
          name: 'Selam Bus',
          city: 'Addis Ababa',
          region: 'Addis Ababa',
          companyStatus: 'ACTIVE',
          activeBuses: 1,
          totalBuses: 2,
        },
      ],
    });
  });

  it('a model without buses has no operators; an unknown model is null', async () => {
    const lonely = await prisma.busModel.create({
      data: {
        model: 'UsageLonely',
        manufacturer: 'Usagemaker',
        yearOfManufacture: 2024,
        totalSeats: 2,
        createdById: ids.admin,
      },
    });
    try {
      expect(await s.bus.busModelUsage(lonely.id)).toEqual({
        activeBuses: 0,
        totalBuses: 0,
        operators: [],
      });
    } finally {
      await prisma.busModel.delete({ where: { id: lonely.id } });
    }
    expect(await s.bus.busModelUsage(randomUUID())).toBeNull();
  });

  it('the usage is for a super admin only', () => {
    const rule = new Reflector().get<unknown>(
      ACCESS_KEY,
      Object.getOwnPropertyDescriptor(BusController.prototype, 'busModelUsage')
        ?.value as (...args: never[]) => unknown,
    );
    expect(rule).toEqual({
      realms: ['SYSTEM'],
      roles: ['SUPER_ADMIN'],
      mode: 'AND',
    });
  });
});

describe('Edit bus model page: updates keep the layout and seat count together', () => {
  const cell = (type: string, seatNumber: string | null = null) => ({
    type,
    seatNumber,
  });
  const threeSeats = [
    [cell('seat', '1'), cell('aisle'), cell('seat', '2')],
    [cell('seat', '3'), cell('aisle'), cell('door')],
  ];
  const fourSeats = [
    [cell('seat', '1'), cell('aisle'), cell('seat', '2')],
    [cell('seat', '3'), cell('aisle'), cell('seat', '4')],
  ];
  let modelId: string;
  let otherId: string;

  beforeAll(async () => {
    const base = {
      manufacturer: 'Editmaker',
      yearOfManufacture: 2024,
      amenities,
    };
    modelId = (
      await s.bus.createBusModel(
        {
          ...base,
          model: 'EM-Edit',
          totalSeats: 3,
          seatLayout: threeSeats,
        } as unknown as CreateBusModelDTO,
        ids.admin,
      )
    ).id;
    otherId = (
      await s.bus.createBusModel(
        {
          ...base,
          model: 'EM-Other',
          totalSeats: 4,
          seatLayout: fourSeats,
        } as unknown as CreateBusModelDTO,
        ids.admin,
      )
    ).id;
  });

  afterAll(async () => {
    await prisma.busModel.deleteMany({
      where: { id: { in: [modelId, otherId] } },
    });
  });

  const stored = () =>
    prisma.busModel.findUniqueOrThrow({ where: { id: modelId } });

  it('a seat count alone must match the stored layout; a layout alone, the stored count', async () => {
    expect(
      await errorOf(() =>
        s.bus.updateBusModel(
          modelId,
          { totalSeats: 4 } as unknown as CreateBusModelDTO,
          ids.admin,
        ),
      ),
    ).toMatchObject({
      status: 400,
      message: 'totalSeats is 4 but the layout has 3 seats',
    });
    expect(
      await errorOf(() =>
        s.bus.updateBusModel(
          modelId,
          { seatLayout: fourSeats } as unknown as CreateBusModelDTO,
          ids.admin,
        ),
      ),
    ).toMatchObject({ status: 400 });
    expect((await stored()).totalSeats).toBe(3);

    const updated = await s.bus.updateBusModel(
      modelId,
      {
        seatLayout: fourSeats,
        totalSeats: 4,
      } as unknown as CreateBusModelDTO,
      ids.admin,
    );
    expect(updated?.totalSeats).toBe(4);
    // Stored as cell types only: seat numbers belong to a bus, not a model.
    expect(updated?.seatLayout).toEqual(
      fourSeats.map((row) => row.map(({ type }) => ({ type }))),
    );
  });

  it("a rename cannot take another model's name; keeping its own name is fine", async () => {
    expect(
      await errorOf(() =>
        s.bus.updateBusModel(
          modelId,
          { model: 'EM-Other' } as unknown as CreateBusModelDTO,
          ids.admin,
        ),
      ),
    ).toMatchObject({ status: 409 });
    expect((await stored()).model).toBe('EM-Edit');
    const same = await s.bus.updateBusModel(
      modelId,
      {
        model: 'EM-Edit',
        description: 'Refitted',
      } as unknown as CreateBusModelDTO,
      ids.admin,
    );
    expect(same).toMatchObject({ model: 'EM-Edit', description: 'Refitted' });
  });

  it('a null description clears it; fields not sent are kept', async () => {
    const cleared = await s.bus.updateBusModel(
      modelId,
      { description: null } as unknown as CreateBusModelDTO,
      ids.admin,
    );
    expect(cleared).toMatchObject({
      model: 'EM-Edit',
      manufacturer: 'Editmaker',
      description: null,
    });
  });
});

describe('Register bus model page: the layout must match the seat count', () => {
  const cell = (type: string, seatNumber: string | null = null) => ({
    type,
    seatNumber,
  });
  const layout = [
    [cell('seat', '1'), cell('aisle'), cell('seat', '2')],
    [cell('seat', '3'), cell('aisle'), cell('door')],
  ];

  it('seatLayoutProblem: seats counted; a model needs no seat numbers', () => {
    expect(seatLayoutProblem(layout, 3)).toBeNull();
    expect(seatLayoutProblem(layout, 4)).toBe(
      'totalSeats is 4 but the layout has 3 seats',
    );
    expect(seatLayoutProblem([[cell('aisle'), cell('door')]], 0)).toBe(
      'The seat layout has no seats',
    );
    // Seat numbers belong to a bus: unnumbered seats are a valid model layout.
    expect(
      seatLayoutProblem(
        [[{ type: 'seat' }, { type: 'aisle' }, { type: 'seat' }]],
        2,
      ),
    ).toBeNull();
  });

  it('a model layout is stored without seat numbers, on create and on edit', async () => {
    const created = await s.bus.createBusModel(
      {
        manufacturer: 'Layoutmaker',
        model: 'LM-NoNumbers',
        yearOfManufacture: 2025,
        totalSeats: 3,
        amenities,
        seatLayout: layout,
      } as unknown as CreateBusModelDTO,
      ids.admin,
    );
    try {
      const stored = async () =>
        (await prisma.busModel.findUniqueOrThrow({ where: { id: created.id } }))
          .seatLayout;
      expect(await stored()).toEqual([
        [{ type: 'seat' }, { type: 'aisle' }, { type: 'seat' }],
        [{ type: 'seat' }, { type: 'aisle' }, { type: 'door' }],
      ]);
      await s.bus.updateBusModel(
        created.id,
        {
          seatLayout: [[cell('seat', '9'), cell('seat', '9')]],
          totalSeats: 2,
        } as unknown as CreateBusModelDTO,
        ids.admin,
      );
      expect(await stored()).toEqual([[{ type: 'seat' }, { type: 'seat' }]]);
    } finally {
      await prisma.busModel.delete({ where: { id: created.id } });
    }
  });

  it('createBusModel and updateBusModel refuse a layout that does not match; nothing is saved', async () => {
    const dto = {
      manufacturer: 'Layoutmaker',
      model: 'LM-Mismatch',
      yearOfManufacture: 2025,
      totalSeats: 45,
      amenities,
      seatLayout: layout,
    } as unknown as CreateBusModelDTO;
    expect(
      await errorOf(() => s.bus.createBusModel(dto, ids.admin)),
    ).toMatchObject({ status: 400 });
    expect(
      await prisma.busModel.count({ where: { model: 'LM-Mismatch' } }),
    ).toBe(0);

    const created = await s.bus.createBusModel(
      { ...dto, model: 'LM-Match', totalSeats: 3 },
      ids.admin,
    );
    try {
      expect(created.totalSeats).toBe(3);
      expect(
        await errorOf(() =>
          s.bus.updateBusModel(
            created.id,
            {
              seatLayout: layout,
              totalSeats: 2,
            } as unknown as CreateBusModelDTO,
            ids.admin,
          ),
        ),
      ).toMatchObject({ status: 400 });
      expect(
        (await prisma.busModel.findUniqueOrThrow({ where: { id: created.id } }))
          .totalSeats,
      ).toBe(3);
    } finally {
      await prisma.busModel.delete({ where: { id: created.id } });
    }
  });
});

describe('Manage bus model page: Active / Inactive with a note, recorded in the audit log', () => {
  let modelId: string;
  let otherId: string;
  const busIds: string[] = [];
  const layout = [[{ type: 'seat', seatNumber: '1' }]];

  beforeAll(async () => {
    const make = async (model: string) =>
      (
        await s.bus.createBusModel(
          {
            model,
            manufacturer: 'Managemaker',
            yearOfManufacture: 2024,
            totalSeats: 1,
            seatLayout: layout,
            amenities,
          } as unknown as CreateBusModelDTO,
          ids.admin,
        )
      ).id;
    modelId = await make('MM-Status');
    otherId = await make('MM-Other');
    const bus = await prisma.bus.create({
      data: {
        companyId: ids.company1,
        busModelId: modelId,
        plateNumber: 'MM-1',
        busNumber: 'MM-1',
        createdById: ids.admin,
      },
    });
    busIds.push(bus.id);
  });

  afterAll(async () => {
    await prisma.bus.deleteMany({
      where: {
        OR: [{ id: { in: busIds } }, { plateNumber: { startsWith: 'MM-' } }],
      },
    });
    await prisma.busModel.deleteMany({
      where: { id: { in: [modelId, otherId] } },
    });
  });

  const enabledOf = async (id: string) =>
    (await prisma.busModel.findUniqueOrThrow({ where: { id } })).enabled;
  const auditOf = (id: string) =>
    prisma.auditLog.findMany({
      where: { entityType: 'bus_model', entityId: id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

  it('sets Inactive with a note and records who, from, to and the note', async () => {
    const row = await s.bus.setBusModelStatus(
      modelId,
      false,
      { userId: ids.admin, role: 'SUPER_ADMIN' },
      '  Superseded by the 2027 model.  ',
    );
    expect(row?.enabled).toBe(false);
    expect(row?.updatedById).toBe(ids.admin);
    const [entry] = await auditOf(modelId);
    expect(entry).toMatchObject({
      action: 'bus_model.status_changed',
      actorId: ids.admin,
      actorRole: 'SUPER_ADMIN',
      companyId: null,
      details: {
        enabled: false,
        previousEnabled: true,
        note: 'Superseded by the 2027 model.',
      },
    });
  });

  it('the same status without a note is refused (409); with a note it records the note alone', async () => {
    expect(
      await errorOf(() => s.bus.setBusModelStatus(modelId, false, ids.admin)),
    ).toMatchObject({
      status: 409,
      message: 'The bus model is already Inactive.',
    });
    expect(await auditOf(modelId)).toHaveLength(1);
    await s.bus.setBusModelStatus(modelId, false, ids.admin, 'Checked again.');
    const entries = await auditOf(modelId);
    expect(entries).toHaveLength(2);
    expect(entries[1].details).toEqual({
      enabled: false,
      previousEnabled: false,
      note: 'Checked again.',
    });
    expect(await enabledOf(modelId)).toBe(false);
  });

  it('an unknown model is 404 and writes nothing', async () => {
    const unknown = randomUUID();
    expect(
      await errorOf(() => s.bus.setBusModelStatus(unknown, true, ids.admin)),
    ).toMatchObject({ status: 404 });
    expect(await auditOf(unknown)).toHaveLength(0);
  });

  it('an inactive model takes no new bus: register, duplicate and move are refused', async () => {
    const refused = {
      status: 400,
      message:
        'Bus model "MM-Status" is inactive: new buses cannot be registered on it.',
    };
    expect(
      await errorOf(() =>
        s.bus.create({
          userId: ids.admin,
          companyId: ids.company1,
          bus: {
            busModelId: modelId,
            plateNumber: 'MM-2',
            busNumber: 'MM-2',
            seatLayout: layout as never,
          },
        }),
      ),
    ).toMatchObject(refused);
    expect(
      await errorOf(() =>
        s.bus.duplicateBus({
          userId: ids.admin,
          companyId: ids.company1,
          bus: { busId: busIds[0], plateNumber: 'MM-3', busNumber: 'MM-3' },
        }),
      ),
    ).toMatchObject(refused);
    expect(
      await errorOf(() =>
        s.bus.update({
          id: ids.bus3,
          userId: ids.admin,
          companyId: null,
          bus: { busModelId: modelId } as never,
        }),
      ),
    ).toMatchObject(refused);
    expect(await prisma.bus.count({ where: { busModelId: modelId } })).toBe(1);
  });

  it('a bus already on an inactive model keeps working and can still be edited', async () => {
    const [updated] = await s.bus.update({
      id: busIds[0],
      userId: ids.admin,
      companyId: ids.company1,
      bus: { busModelId: modelId, busNumber: 'MM-1B' } as never,
    });
    expect(updated).toMatchObject({ busModelId: modelId, busNumber: 'MM-1B' });
  });

  it('an unknown model is 404 when registering a bus', async () => {
    expect(
      await errorOf(() =>
        s.bus.create({
          userId: ids.admin,
          companyId: ids.company1,
          bus: {
            busModelId: randomUUID(),
            plateNumber: 'MM-4',
            busNumber: 'MM-4',
            seatLayout: layout as never,
          },
        }),
      ),
    ).toMatchObject({ status: 404, message: 'Bus model not found.' });
  });

  it('set Active again: new buses are allowed', async () => {
    await s.bus.setBusModelStatus(modelId, true, ids.admin);
    const created = await s.bus.create({
      userId: ids.admin,
      companyId: ids.company1,
      bus: {
        busModelId: modelId,
        plateNumber: 'MM-5',
        busNumber: 'MM-5',
        seatLayout: layout as never,
      },
    });
    expect(created?.busModelId).toBe(modelId);
  });

  it('the older toggle endpoint is recorded too', async () => {
    const row = await s.bus.toggleBusModelStatus(otherId, ids.admin);
    expect(row?.enabled).toBe(false);
    const [entry] = await auditOf(otherId);
    expect(entry.details).toEqual({ enabled: false, previousEnabled: true });
  });

  it('history: changes and notes newest first, then the registration, with names', async () => {
    const history = await s.bus.busModelStatusHistory(modelId);
    expect(
      history.map((h) => [h.action, h.enabled, h.previousEnabled, h.note]),
    ).toEqual([
      ['bus_model.status_changed', true, false, null],
      ['bus_model.status_changed', false, false, 'Checked again.'],
      [
        'bus_model.status_changed',
        false,
        true,
        'Superseded by the 2027 model.',
      ],
      ['bus_model.created', true, null, null],
    ]);
    expect(history[3].id).toBe(`created-${modelId}`);
    expect(history.every((h) => h.actor?.id === ids.admin)).toBe(true);
    expect(history[0].actor).toEqual(
      expect.objectContaining({
        firstName: expect.any(String) as unknown,
        role: expect.any(String) as unknown,
      }),
    );
    expect(
      await errorOf(() => s.bus.busModelStatusHistory(randomUUID())),
    ).toMatchObject({ status: 404 });
  });

  it('the status endpoints are for a super admin only', () => {
    for (const name of ['setBusModelStatus', 'busModelStatusHistory']) {
      const rule = new Reflector().get<unknown>(
        ACCESS_KEY,
        Object.getOwnPropertyDescriptor(BusController.prototype, name)
          ?.value as (...args: never[]) => unknown,
      );
      expect(rule).toEqual({
        realms: ['SYSTEM'],
        roles: ['SUPER_ADMIN'],
        mode: 'AND',
      });
    }
  });

  it('the body takes a boolean and an optional trimmed note of at most 500 characters', async () => {
    const errors = async (body: object) =>
      (
        await validate(plainToInstance(UpdateBusModelStatusDto, body), {
          whitelist: true,
        })
      ).map((e) => e.property);
    expect(await errors({ enabled: false, note: 'ok' })).toEqual([]);
    expect(await errors({ enabled: true })).toEqual([]);
    expect(await errors({ enabled: 'no' })).toEqual(['enabled']);
    expect(await errors({ enabled: true, note: '   ' })).toEqual(['note']);
    expect(await errors({ enabled: true, note: 'x'.repeat(501) })).toEqual([
      'note',
    ]);
  });
});

// ---------------------------------------------------------------- company buses pages

describe('Company buses pages (decisions 2026-12-26)', () => {
  const c3 = randomUUID();
  const c4 = randomUUID();
  const m3 = randomUUID(); // a grid of 4 seats
  const m4 = randomUUID(); // no grid stored
  const driverUser = randomUUID();
  const driver = randomUUID();
  const route = randomUUID();
  const grid = [
    [{ type: 'driver' }, { type: 'door' }],
    [{ type: 'seat' }, { type: 'aisle' }, { type: 'seat' }],
    [{ type: 'seat' }, { type: 'aisle' }, { type: 'seat' }],
  ];
  const numbered = (...numbers: (string | null)[]) => {
    let i = 0;
    return grid.map((row) =>
      row.map((cell) => ({
        type: cell.type,
        seatNumber: cell.type === 'seat' ? numbers[i++] : null,
      })),
    );
  };
  const four = () => numbered('1A', '1B', '2A', '2B');
  const register = (
    companyId: string,
    plateNumber: string,
    busNumber: string,
    seatLayout: unknown = four(),
    busModelId = m3,
  ) =>
    s.bus.create({
      userId: ids.admin,
      companyId,
      bus: {
        busModelId,
        plateNumber,
        busNumber,
        seatLayout: seatLayout as never,
      },
    });
  const statusOf = async (id: string) =>
    (await prisma.bus.findUniqueOrThrow({ where: { id } })).status;

  beforeAll(async () => {
    for (const [id, name, lic] of [
      [c3, 'Abay Buses', 'LIC-B3'],
      [c4, 'Zemen Buses', 'LIC-B4'],
    ]) {
      await prisma.$executeRaw`
        INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                         status, "commissionValue", settings, "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${lic}, ${name}, '0911111112', 'Addis Ababa', 'Addis Ababa',
                'ACTIVE', 7.5, '{}'::json, ${day(1)}, ${day(1)})`;
    }
    await prisma.$executeRaw`
      INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats", class,
                              "fuelType", "seatLayout", enabled, "createdById", "createdAt", "updatedAt")
      VALUES (${m3}::uuid, 'ZK6122', 'Yutong', 2024, 4, 'vip', 'diesel',
              ${JSON.stringify(grid)}::json, true, ${ids.admin}::uuid, ${day(1)}, ${day(1)}),
             (${m4}::uuid, 'KLQ6129', 'Higer', 2022, 4, 'standard', 'diesel',
              NULL, true, ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
  });

  it('register: seat numbers are trimmed and only seats keep one; a layout that cannot be sold is 400', async () => {
    const layout = numbered(' 1A ', '1B', '2A', '2B');
    (layout[0][1] as { seatNumber: string | null }).seatNumber = 'X';
    const bus = await register(c3, 'BB-1', '001', layout);
    expect(bus?.seatLayout).toEqual(four());

    for (const [bad, message] of [
      [numbered('1A', '', '2A', '2B'), 'A seat has no seat number.'],
      [numbered('1A', null, null, '2B'), '2 seats have no seat number.'],
      [
        numbered('1A', '1A', '2A', '2B'),
        'Seat number 1A is used more than once.',
      ],
      [
        [[{ type: 'seat', seatNumber: '1' }]],
        "The seat layout does not match the bus model's layout.",
      ],
      [
        [[{ type: 'aisle', seatNumber: null }]],
        'The seat layout has no seats.',
      ],
    ] as const) {
      expect(await errorOf(() => register(c3, 'BB-X', '0XX', bad))).toEqual({
        error: 'BadRequestException',
        status: 400,
        message,
      });
    }
    // A model without a stored grid takes any sellable layout.
    expect(
      (
        await register(
          c3,
          'BB-5',
          '005',
          [[{ type: 'seat', seatNumber: '1' }]],
          m4,
        )
      )?.busModelId,
    ).toBe(m4);
    expect(await prisma.bus.count({ where: { plateNumber: 'BB-X' } })).toBe(0);
  });

  it('plate numbers are unique everywhere, bus numbers within a company; letter case is ignored', async () => {
    expect(await errorOf(() => register(c4, 'bb-1', '009'))).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'Bus with plate number bb-1 already exists',
    });
    expect(await errorOf(() => register(c3, 'BB-2', '001'))).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'Bus number 001 is already used by another bus of the company',
    });
    // Another company may use the same bus number.
    const other = await register(c4, 'BB-3', '001');
    expect(other?.companyId).toBe(c4);

    const own = (
      await prisma.bus.findFirstOrThrow({ where: { plateNumber: 'BB-1' } })
    ).id;
    const edit = (bus: Partial<UpdateBusDTO>) =>
      s.bus.update({
        id: own,
        userId: ids.admin,
        companyId: c3,
        bus: {
          busModelId: m3,
          plateNumber: 'BB-1',
          busNumber: '001',
          seatLayout: four() as never,
          ...bus,
        },
      });
    // Keeping its own numbers is fine.
    expect((await edit({}))[0]).toMatchObject({
      busNumber: '001',
      updatedById: ids.admin,
    });
    expect(await errorOf(() => edit({ busNumber: '005' }))).toMatchObject({
      status: 400,
      message: 'Bus number 005 is already used by another bus of the company',
    });
    expect(await errorOf(() => edit({ plateNumber: 'BB-3' }))).toMatchObject({
      status: 400,
      message: 'Bus with plate number BB-3 already exists',
    });
  });

  it('duplicate: the entered bus number and status, the source model and layout', async () => {
    const source = await prisma.bus.findFirstOrThrow({
      where: { plateNumber: 'BB-1' },
    });
    const copy = await s.bus.duplicateBus({
      userId: ids.admin,
      companyId: c3,
      bus: {
        busId: source.id,
        plateNumber: 'BB-4',
        busNumber: '002',
        status: BusStatus.MAINTENANCE,
      },
    });
    expect(copy).toMatchObject({
      busNumber: '002',
      plateNumber: 'BB-4',
      status: 'maintenance',
      busModelId: m3,
      companyId: c3,
      seatLayout: four(),
    });
    expect(
      await errorOf(() =>
        s.bus.duplicateBus({
          userId: ids.admin,
          companyId: c3,
          bus: { busId: source.id, plateNumber: 'BB-6', busNumber: '002' },
        }),
      ),
    ).toMatchObject({
      status: 400,
      message: 'Bus number 002 is already used by another bus of the company',
    });
    // Another company's bus is not a source.
    expect(
      await errorOf(() =>
        s.bus.duplicateBus({
          userId: ids.admin,
          companyId: c4,
          bus: { busId: source.id, plateNumber: 'BB-6', busNumber: '090' },
        }),
      ),
    ).toMatchObject({ status: 404 });
    expect(await prisma.bus.count({ where: { plateNumber: 'BB-6' } })).toBe(0);
  });

  it('status: any change, with a note; the same status needs a note; history newest first, registration last', async () => {
    const id = (
      await prisma.bus.findFirstOrThrow({ where: { plateNumber: 'BB-1' } })
    ).id;
    const actor = { userId: ids.admin, role: 'SUPER_ADMIN' };
    await s.bus.toggleBusStatus(id, actor, BusStatus.RETIRED, c3, 'Sold');
    // Retired is not final.
    await s.bus.toggleBusStatus(id, actor, BusStatus.MAINTENANCE, c3);
    expect(
      await errorOf(() =>
        s.bus.toggleBusStatus(id, actor, BusStatus.MAINTENANCE, c3),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'The bus is already maintenance.',
    });
    await s.bus.toggleBusStatus(
      id,
      actor,
      BusStatus.MAINTENANCE,
      c3,
      '  Brakes  ',
    );
    // A status chosen on the edit page is recorded too.
    await s.bus.update({
      id,
      userId: ids.admin,
      companyId: c3,
      bus: {
        busModelId: m3,
        plateNumber: 'BB-1',
        busNumber: '001',
        seatLayout: four() as never,
        status: BusStatus.ACTIVE,
      },
    });
    expect(await statusOf(id)).toBe('active');

    const history = await s.bus.busStatusHistory(id, c3);
    expect(
      history.map(({ action, status, previousStatus, note, actor: who }) => ({
        action,
        status,
        previousStatus,
        note,
        actor: who?.id === ids.admin,
      })),
    ).toEqual([
      {
        action: 'bus.status_changed',
        status: 'active',
        previousStatus: 'maintenance',
        note: null,
        actor: true,
      },
      {
        action: 'bus.status_changed',
        status: 'maintenance',
        previousStatus: 'maintenance',
        note: 'Brakes',
        actor: true,
      },
      {
        action: 'bus.status_changed',
        status: 'maintenance',
        previousStatus: 'retired',
        note: null,
        actor: true,
      },
      {
        action: 'bus.status_changed',
        status: 'retired',
        previousStatus: 'active',
        note: 'Sold',
        actor: true,
      },
      {
        action: 'bus.created',
        status: 'active',
        previousStatus: null,
        note: null,
        actor: true,
      },
    ]);

    // Another company's bus is not found, and nothing changes.
    expect(await errorOf(() => s.bus.busStatusHistory(id, c4))).toMatchObject({
      status: 404,
    });
    expect(
      await errorOf(() =>
        s.bus.toggleBusStatus(id, actor, BusStatus.RETIRED, c4),
      ),
    ).toMatchObject({ status: 404 });
    expect(await statusOf(id)).toBe('active');
  });

  it('a bus registered before the audit log has its row as registration', async () => {
    const history = await s.bus.busStatusHistory(ids.bus3, null);
    expect(history.at(-1)).toMatchObject({
      id: `created-${ids.bus3}`,
      action: 'bus.created',
      status: 'active',
      actor: { id: ids.admin },
    });
  });

  it('stats and list filters stay inside the company', async () => {
    expect(await s.bus.busStats(c3)).toEqual({
      total: 3,
      byStatus: { active: 2, maintenance: 1, retired: 0, inactive: 0 },
      models: [
        {
          id: m3,
          manufacturer: 'Yutong',
          model: 'ZK6122',
          yearOfManufacture: 2024,
          class: 'vip',
          buses: 2,
        },
        {
          id: m4,
          manufacturer: 'Higer',
          model: 'KLQ6129',
          yearOfManufacture: 2022,
          class: 'standard',
          buses: 1,
        },
      ],
    });
    expect((await s.bus.busStats(c4)).total).toBe(1);

    const plates = async (query: Partial<BusListQueryDto>, companyId = c3) =>
      (
        await s.bus.findAllBusses(
          { ...page({ sortBy: 'plateNumber', sortOrder: 'ASC' }), ...query },
          companyId,
        )
      ).data.map((b) => b.plateNumber);
    expect(await plates({})).toEqual(['BB-1', 'BB-4', 'BB-5']);
    expect(await plates({ status: BusStatus.MAINTENANCE })).toEqual(['BB-4']);
    expect(await plates({ class: BusClass.STANDARD })).toEqual(['BB-5']);
    expect(await plates({ busModelId: m3 })).toEqual(['BB-1', 'BB-4']);
    expect(await plates({ search: 'higer' })).toEqual(['BB-5']);
    expect(await plates({ search: 'zk61' })).toEqual(['BB-1', 'BB-4']);
    expect(await plates({ search: 'yutong' }, c4)).toEqual(['BB-3']);
  });

  it('trips: the next open ones with their count, then the latest others; another company is 404', async () => {
    const id = (
      await prisma.bus.findFirstOrThrow({ where: { plateNumber: 'BB-1' } })
    ).id;
    await prisma.$executeRaw`
      INSERT INTO users (id, "firstName", "lastName", email, phone, password, realm, role,
                         "companyId", "createdAt", "updatedAt")
      VALUES (${driverUser}::uuid, 'Dan', 'Driver', 'dan.b@example.com', '0911000777', 'hash',
              'TRANSPORT_COMPANY', 'DRIVER', ${c3}::uuid, ${day(1)}, ${day(1)})`;
    await prisma.$executeRaw`
      INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", status, "createdById",
                           "drivingLicensIssuedOn", "drivingLicenseExpresOn", "createdAt", "updatedAt")
      VALUES (${driver}::uuid, ${c3}::uuid, ${driverUser}::uuid, 'L-B3', 'ACTIVE', ${ids.admin}::uuid,
              ${day(1)}, ${day(2)}, ${day(1)}, ${day(1)})`;
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                          "destinationTerminalId", distance, price, stops, "isActive",
                          "estimatedDurationMinutes", "createdById", "createdAt", "updatedAt")
      VALUES (${route}::uuid, ${c3}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid,
              ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 100, 300, '[]'::json, true, 120,
              ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
    const hour = 3600 * 1000;
    const trip = async (offsetHours: number, status: string) => {
      const tripId = randomUUID();
      const dep = new Date(Date.now() + offsetHours * hour);
      const arr = new Date(dep.getTime() + 2 * hour);
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "baseFare", "currentFare", "totalSeats", "availableSeats", "bookedSeats",
                           status, "departureTime", "arrivalTime")
        VALUES (${tripId}::uuid, ${c3}::uuid, ${route}::uuid, ${id}::uuid, ${driver}::uuid,
                ${ids.cityAddis}::uuid, ${ids.terminalAddis}::uuid, ${ids.cityAdama}::uuid,
                ${ids.terminalAdama}::uuid, 300, 300, 4, 1, 3, ${status}::trips_status_enum,
                ${dep}, ${arr})`;
      return tripId;
    };
    const later = await trip(48, 'scheduled');
    const soon = await trip(24, 'delayed');
    const cancelled = await trip(30, 'cancelled');
    const past = await trip(-24, 'completed');

    const trips = await s.bus.busTrips(id, c3);
    expect(trips.upcomingCount).toBe(2);
    expect(trips.upcoming.map((t) => t.id)).toEqual([soon, later]);
    expect(trips.recent.map((t) => t.id)).toEqual([cancelled, past]);
    expect(trips.upcoming[0]).toMatchObject({
      status: 'delayed',
      origin: 'Addis Ababa',
      destination: 'Adama',
      totalSeats: 4,
      bookedSeats: 3,
    });
    expect(await errorOf(() => s.bus.busTrips(id, c4))).toMatchObject({
      status: 404,
    });
  });

  it('the request bodies: status and note on duplicate, edit and status; companyId optional', async () => {
    const errors = async (cls: new () => object, body: object) =>
      (await validate(plainToInstance(cls, body), { whitelist: true })).map(
        (e) => e.property,
      );
    expect(
      await errors(DuplicateBusDTO, {
        busId: randomUUID(),
        plateNumber: ' P ',
        busNumber: 'N',
      }),
    ).toEqual([]);
    expect(
      await errors(DuplicateBusDTO, {
        busId: randomUUID(),
        plateNumber: '  ',
        busNumber: 'N',
        status: 'parked',
      }),
    ).toEqual(['plateNumber', 'status']);
    expect(
      await errors(UpdateBusDTO, {
        busModelId: randomUUID(),
        plateNumber: 'P',
        busNumber: 'N',
        seatLayout: [[{ type: 'seat', seatNumber: '123456789' }]],
        status: 'retired',
      }),
    ).toEqual(['seatLayout']);
    expect(
      await errors(UpdateBusStatusDto, { status: 'inactive', note: '  ' }),
    ).toEqual(['note']);
    expect(
      await errors(UpdateBusStatusDto, {
        status: 'inactive',
        note: 'x'.repeat(501),
      }),
    ).toEqual(['note']);
    expect(
      await errors(BusListQueryDto, { status: 'retired', class: 'vip' }),
    ).toEqual([]);
    expect(
      await errors(BusListQueryDto, { busModelId: 'x', status: 'gone' }),
    ).toEqual(['busModelId', 'status']);
  });

  it('the new bus routes are for super and company admins', () => {
    const reflector = new Reflector();
    for (const name of ['busStats', 'busStatusHistory', 'busTrips'] as const) {
      expect(
        reflector.get<unknown>(
          ACCESS_KEY,
          Object.getOwnPropertyDescriptor(BusController.prototype, name)
            ?.value as (...args: never[]) => unknown,
        ),
      ).toEqual({
        realms: ['SYSTEM', 'TRANSPORT_COMPANY'],
        roles: ['SUPER_ADMIN', 'COMPANY_ADMIN'],
        mode: 'AND',
      });
    }
  });
});

// ---------------------------------------------------------------- route pages (2026-12-26)

describe('Route pages: stats, filters, status, history, operations (2026-12-26)', () => {
  let routeId: string;

  it('create: takes an initial status and records the registration', async () => {
    const created = (await s.route.create({
      userId: { userId: ids.admin, role: 'COMPANY_ADMIN' },
      companyId: ids.company2,
      route: newRoute({
        origin: ids.cityAddis,
        destination: ids.cityHawassa,
        originTerminalId: ids.terminalAddis,
        destinationTerminalId: ids.terminalHawassa,
        description: 'Rift Valley express',
        stops: [{ cityName: 'Ziway', distanceFromOrigin: 160 }],
        isActive: false,
      }),
    })) as { id: string; isActive: boolean };
    routeId = created.id;
    expect(created.isActive).toBe(false);
    const history = await s.route.routeStatusHistory(routeId, ids.company2);
    expect(history.map((e) => [e.action, e.isActive, e.actor?.id])).toEqual([
      ['route.created', false, ids.admin],
    ]);
  });

  it('create and update: the two ends must differ and terminals be in their city', async () => {
    const create = (over: Partial<CreateRouteDto>) =>
      errorOf(() =>
        s.route.create({
          userId: ids.admin,
          companyId: ids.company2,
          route: newRoute(over),
        }),
      );
    expect(
      await create({ origin: ids.cityAdama, destination: ids.cityAdama }),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'The departure and destination cities must differ.',
    });
    expect(
      await create({
        originTerminalId: ids.terminalAddis,
      }),
    ).toMatchObject({
      status: 400,
      message: 'The departure terminal is not in the departure city.',
    });
    expect(
      await create({ destinationTerminalId: ids.terminalHawassa }),
    ).toMatchObject({
      status: 400,
      message: 'The destination terminal is not in the destination city.',
    });
  });

  it('update: saves terminals; another route of the company with the same pair is 409', async () => {
    expect(
      await errorOf(() =>
        s.route.update({
          userId: ids.admin,
          id: routeId,
          companyId: ids.company2,
          route: newRoute({
            origin: ids.cityHawassa,
            destination: ids.cityAdama,
            originTerminalId: ids.terminalHawassa,
            destinationTerminalId: ids.terminalAdama,
          }),
        }),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'Route already exists',
    });
    // Its own pair is not a conflict; isActive left out keeps the status.
    const same = await s.route.update({
      userId: ids.admin,
      id: routeId,
      companyId: ids.company2,
      route: newRoute({
        origin: ids.cityAddis,
        destination: ids.cityHawassa,
        originTerminalId: ids.terminalAddis,
        destinationTerminalId: ids.terminalHawassa,
        description: 'Rift Valley express',
        stops: [{ cityName: 'Ziway', distanceFromOrigin: 160 }],
        fare: 650,
        distance: 275,
      }),
    });
    expect(same).toMatchObject({
      originTerminalId: ids.terminalAddis,
      destinationTerminalId: ids.terminalHawassa,
      price: '650.00',
      isActive: false,
    });
  });

  it('setRouteStatus: changes with a note; same status needs a note; other company is 404', async () => {
    const actor = { userId: ids.admin, role: 'COMPANY_ADMIN' };
    const active = await s.route.setRouteStatus(
      routeId,
      actor,
      true,
      ids.company2,
      '  Opened for sales  ',
    );
    expect(active?.isActive).toBe(true);
    expect(
      await errorOf(() =>
        s.route.setRouteStatus(routeId, actor, true, ids.company2),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'The route is already active.',
    });
    await s.route.setRouteStatus(routeId, actor, true, ids.company2, 'Checked');
    expect(
      await errorOf(() =>
        s.route.setRouteStatus(routeId, actor, false, ids.company1),
      ),
    ).toMatchObject({ status: 404 });
    expect(
      await errorOf(() =>
        s.route.setRouteStatus(routeId, randomUUID(), false, ids.company2),
      ),
    ).toMatchObject({ status: 401 });

    const history = await s.route.routeStatusHistory(routeId, ids.company2);
    expect(
      history.map((e) => [e.action, e.previousIsActive, e.isActive, e.note]),
    ).toEqual([
      ['route.status_changed', true, true, 'Checked'],
      ['route.status_changed', false, true, 'Opened for sales'],
      ['route.created', null, false, null],
    ]);
    expect(
      await errorOf(() => s.route.routeStatusHistory(routeId, ids.company1)),
    ).toMatchObject({ status: 404 });
  });

  it('update: a changed isActive goes to the status history', async () => {
    await s.route.update({
      userId: ids.admin,
      id: routeId,
      companyId: ids.company2,
      route: newRoute({
        origin: ids.cityAddis,
        destination: ids.cityHawassa,
        originTerminalId: ids.terminalAddis,
        destinationTerminalId: ids.terminalHawassa,
        isActive: false,
      }),
    });
    const [latest] = await s.route.routeStatusHistory(routeId, ids.company2);
    expect([latest.previousIsActive, latest.isActive, latest.note]).toEqual([
      true,
      false,
      null,
    ]);
  });

  it('a route seeded without audit entries gets its row as the registration', async () => {
    const history = await s.route.routeStatusHistory(ids.route2, ids.company2);
    expect(history.at(-1)).toMatchObject({
      id: `created-${ids.route2}`,
      action: 'route.created',
      isActive: true,
    });
  });

  it('getRoutes: status filter, and search on terminals and description', async () => {
    const list = (over: Partial<RouteListQueryDto>) =>
      s.route.getRoutes({ ...page(), ...over }, ids.company2);
    const inactive = await list({ status: 'inactive' });
    expect(inactive.data.every((r) => !r.isActive)).toBe(true);
    expect(inactive.data.map((r) => r.id)).toContain(routeId);
    const active = await list({ status: 'active' });
    expect(active.data.every((r) => r.isActive)).toBe(true);
    expect(
      (await list({ search: 'RETURN' })).data.map((r) => r.id),
    ).toEqual([routeId]);
    // route2 (Adama Main → …) is found by its terminal.
    expect(
      (await list({ search: 'adama main' })).data.map((r) => r.id),
    ).toEqual([ids.route2]);
  });

  it('routeStats: counts and averages in the caller scope', async () => {
    const rows = await prisma.route.findMany({
      where: { companyId: ids.company2 },
      select: { isActive: true, price: true, distance: true },
    });
    const stats = await s.route.routeStats(ids.company2);
    const sum = rows.reduce((t, r) => t + Number(r.price), 0);
    expect(stats).toEqual({
      total: rows.length,
      active: rows.filter((r) => r.isActive).length,
      inactive: rows.filter((r) => !r.isActive).length,
      averageFare: (sum / rows.length).toFixed(2),
      averageDistance: Math.round(
        rows.reduce((t, r) => t + r.distance, 0) / rows.length,
      ),
    });
    const none = await s.route.routeStats(randomUUID());
    expect(none).toEqual({
      total: 0,
      active: 0,
      inactive: 0,
      averageFare: null,
      averageDistance: null,
    });
  });

  it('routeOperations: no trips yet; other company is 404', async () => {
    expect(await s.route.routeOperations(routeId, ids.company2)).toEqual({
      upcomingTrips: 0,
      tripsNext7Days: 0,
      assignedBuses: 0,
      averageOccupancy: null,
      occupancyTrips: 0,
    });
    expect(
      await errorOf(() => s.route.routeOperations(routeId, ids.company1)),
    ).toMatchObject({ status: 404 });
  });

  it('only an active route takes a new trip', () => {
    expect(() => assertRouteTakesNewTrips({ isActive: true })).not.toThrow();
    expect(() => assertRouteTakesNewTrips({ isActive: false })).toThrow(
      'This route is inactive: only an active route can take a new trip.',
    );
  });

  it('validates the new DTOs', async () => {
    const errors = async (dto: new () => object, body: object) =>
      (await validate(plainToInstance(dto, body), { whitelist: true })).map(
        (e) => e.property,
      );
    expect(await errors(UpdateRouteStatusDto, { isActive: false })).toEqual([]);
    expect(
      await errors(UpdateRouteStatusDto, { isActive: 'no', note: '   ' }),
    ).toEqual(['isActive', 'note']);
    expect(await errors(RouteListQueryDto, { status: 'paused' })).toEqual([
      'status',
    ]);
  });

  it('the new route endpoints are for super and company admins', () => {
    const reflector = new Reflector();
    for (const name of [
      'routeStats',
      'routeStatusHistory',
      'routeOperations',
      'setRouteStatus',
    ] as const) {
      expect(
        reflector.get<unknown>(
          ACCESS_KEY,
          Object.getOwnPropertyDescriptor(RouteController.prototype, name)
            ?.value as (...args: never[]) => unknown,
        ),
      ).toEqual({
        realms: ['SYSTEM', 'TRANSPORT_COMPANY'],
        roles: ['SUPER_ADMIN', 'COMPANY_ADMIN'],
        mode: 'AND',
      });
    }
  });
});
