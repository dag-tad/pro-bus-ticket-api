/**
 * Characterization tests for the city, terminals and cancellation-policy services
 * (PRISMA_MIGRATION_PLAN.md step 4a, section 7). The snapshots were recorded with the
 * TypeORM implementation; the Prisma implementation must produce the same output.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *   npm run test:db:down
 *
 * Normalization (applied to both implementations, after a JSON round trip like an
 * HTTP response): seeded ids become labels, other uuids `<uuid>`, dates not seeded
 * here `<date>`, keys with null values are dropped (null and absent are treated as
 * equal), user secrets (password, passwordHistory, fanNumber) are dropped, and lists
 * whose order the services do not define are sorted.
 */
// Time zone: test/support/global-setup.ts sets TZ=UTC (production runs in UTC).
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { CityController } from 'src/city/city.controller';
import { CityService } from 'src/city/city.service';
import { CityListQueryDto } from 'src/dto/city-list-query.dto';
import { CreateCityDTO } from 'src/dto/create-city.dto';
import { TerminalListQueryDto } from 'src/dto/terminal-list-query.dto';
import { UpdateCityDTO } from 'src/dto/update-city.dto';
import { CreateTerminalDTO } from 'src/dto/create-terminal.dto';
import { UpdateTerminalStatusDto } from 'src/dto/update-terminal-status.dto';
import { TerminalsService } from 'src/terminals/terminals.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CancellationPolicyService,
  checkTiers,
} from 'src/cancellation-policy/cancellation-policy.service';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CancellationPolicyListQueryDto } from 'src/dto/cancellation-policy-list-query.dto';
import { UpdateCancellationPolicyStatusDto } from 'src/dto/update-cancellation-policy-status.dto';
import { CancellationPolicyController } from 'src/cancellation-policy/cancellation-policy.controller';
import {
  CancellationPolicyTierDTO,
  CreateCancellationPolicyDTO,
} from 'src/dto/cancellation-policy-tier.dto';
import { REGION } from 'src/enums/region.enum';
import { PrismaService } from 'src/prisma/prisma.service';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ACCESS_KEY } from 'src/decorators/access.decorator';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { TerminalsController } from 'src/terminals/terminals.controller';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

// ---------------------------------------------------------------- services under test

interface Services {
  city: CityService;
  terminals: TerminalsService;
  policies: CancellationPolicyService;
}

// The snapshots were recorded with the TypeORM services (same scenarios, same
// normalization); since step 4a the services run on Prisma.
function buildServices(client: PrismaService): Services {
  return {
    city: new CityService(client),
    terminals: new TerminalsService(client),
    policies: new CancellationPolicyService(client),
  };
}

// ---------------------------------------------------------------- seed + normalization

const ids = {
  admin: randomUUID(),
  company1: randomUUID(),
  company2: randomUUID(),
  cityAddis: randomUUID(),
  cityAdama: randomUUID(),
  cityMekelle: randomUUID(),
  terminalBole: randomUUID(),
  terminalLamberet: randomUUID(),
  terminalAdama: randomUUID(),
  terminalNoCity: randomUUID(),
  policy1: randomUUID(),
  policy2: randomUUID(),
  tier1a: randomUUID(),
  tier1b: randomUUID(),
  tier2a: randomUUID(),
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

function sortBy<T>(list: T[], key: (t: T) => string | number): T[] {
  return [...list].sort((a, b) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0,
  );
}

/** A normalized JSON object, as the client would receive it. */
type Row = { [key: string]: unknown };
interface PageResult {
  data: Row[];
  meta: { totalItems: number } & Row;
}

const normRow = (value: unknown) => norm(value) as Row;
const normRows = (value: unknown) => norm(value) as Row[];
const normPage = (value: unknown) => norm(value) as PageResult;

/** Tier order is not defined by the service (no ORDER BY), so tests sort it. */
function sortTiers(policy: Row): Row {
  if (!Array.isArray(policy.tiers)) return policy;
  return {
    ...policy,
    tiers: sortBy(policy.tiers as Row[], (t) => Number(t.hoursBeforeDeparture)),
  };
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

function page(over: Partial<PaginationDto> = {}): PaginationDto {
  return Object.assign(new PaginationDto(), over);
}

async function seed(prisma: PrismaService): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                       "fanNumber", realm, role, "createdAt", "updatedAt")
    VALUES (${ids.admin}::uuid, 'Ada', 'Admin', 'ada@example.com', '0911000000', 'hash',
            ARRAY['old-hash'], 'FAN-1', 'SYSTEM', 'SUPER_ADMIN', ${day(1)}, ${day(1)})`;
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
    INSERT INTO cities (id, region, "cityName", "createdById", "createdAt", "updatedAt") VALUES
      (${ids.cityAddis}::uuid, 'Addis Ababa', 'Bole', ${ids.admin}::uuid, ${day(1)}, ${day(1)}),
      (${ids.cityAdama}::uuid, 'Oromia', 'Adama', NULL, ${day(2)}, ${day(2)}),
      (${ids.cityMekelle}::uuid, 'Tigray', 'Mekelle', NULL, ${day(3)}, NULL)`;
  await prisma.$executeRaw`
    INSERT INTO terminals (id, name, address, coordinates, phone, email, description,
                           "isActive", "cityId", "createdAt", "updatedAt") VALUES
      (${ids.terminalBole}::uuid, 'Bole Terminal', '{"subCity":"Bole","woreda":"03"}'::json,
       '{"lat":9.0,"lng":38.8}'::json, '0911222333', 'bole@example.com', 'Main',
       true, ${ids.cityAddis}::uuid, ${day(1)}, ${day(1)}),
      (${ids.terminalLamberet}::uuid, 'Lamberet', NULL, NULL, NULL, NULL, NULL,
       false, ${ids.cityAddis}::uuid, ${day(2)}, ${day(2)}),
      (${ids.terminalAdama}::uuid, 'Adama Main', NULL, NULL, NULL, NULL, NULL,
       true, ${ids.cityAdama}::uuid, ${day(3)}, ${day(3)}),
      (${ids.terminalNoCity}::uuid, 'Floating', NULL, NULL, NULL, NULL, NULL,
       true, NULL, ${day(4)}, ${day(4)})`;
  await prisma.$executeRaw`
    INSERT INTO cancellation_policies (id, "companyId", description, enabled, "createdAt", "updatedAt") VALUES
      (${ids.policy1}::uuid, ${ids.company1}::uuid, 'Standard', true, ${day(5)}, ${day(5)}),
      (${ids.policy2}::uuid, ${ids.company2}::uuid, NULL, true, ${day(6)}, ${day(6)})`;
  await prisma.$executeRaw`
    INSERT INTO cancellation_policy_tiers (id, "hoursBeforeDeparture", "refundPercentage",
                                           "timeWindowLabel", policy_tier_id) VALUES
      (${ids.tier1a}::uuid, 2.5, 80, '2.5 hours before', ${ids.policy1}::uuid),
      (${ids.tier1b}::uuid, 1, 50, NULL, ${ids.policy1}::uuid),
      (${ids.tier2a}::uuid, 24, 100, '1 day before', ${ids.policy2}::uuid)`;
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

// ---------------------------------------------------------------- city

describe('CityService', () => {
  it('findAll: defaults (createdAt DESC)', async () => {
    expect(norm(await s.city.findAll(page()))).toMatchSnapshot();
  });

  it('findAll: cityName ASC, page 2 of 2', async () => {
    expect(
      norm(
        await s.city.findAll(
          page({ page: 2, limit: 2, sortBy: 'cityName', sortOrder: 'ASC' }),
        ),
      ),
    ).toMatchSnapshot();
  });

  it('create: region with a space, returns creator relations', async () => {
    const created = await s.city.create(ids.admin, {
      region: REGION.ADDIS_ABABA,
      cityName: 'Kality',
    });
    expect(norm(created)).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- cities page

describe('Cities page: region filter, region search and summary', () => {
  // After the create test above: Bole and Kality (Addis Ababa), Adama (Oromia),
  // Mekelle (Tigray).
  const names = (result: { data: { cityName: string }[] }) =>
    result.data.map((c) => c.cityName);
  const query = (over: Partial<CityListQueryDto>) =>
    Object.assign(new CityListQueryDto(), over);

  it('the region filter keeps only that region', async () => {
    const result = await s.city.findAll(
      query({
        region: REGION.ADDIS_ABABA,
        sortBy: 'cityName',
        sortOrder: 'ASC',
      }),
    );
    expect(names(result)).toEqual(['Bole', 'Kality']);
    expect(result.meta.totalItems).toBe(2);
  });

  it('the search matches a region name as well as a city name', async () => {
    const byRegion = await s.city.findAll(query({ search: 'orom' }));
    expect(names(byRegion)).toEqual(['Adama']);
    const byCity = await s.city.findAll(query({ search: 'MEK' }));
    expect(names(byCity)).toEqual(['Mekelle']);
    const both = await s.city.findAll(
      query({ search: 'a', region: REGION.TIGRAY }),
    );
    // "Tigray" contains an a: the region filter still applies.
    expect(names(both)).toEqual(['Mekelle']);
    expect(names(await s.city.findAll(query({ search: 'zzz' })))).toEqual([]);
  });

  it('sorting by region groups each region, its cities in name order', async () => {
    const result = await s.city.findAll(
      query({ sortBy: 'region', sortOrder: 'ASC' }),
    );
    // Region order is the enum's: Addis Ababa, Dire Dawa, Tigray, …, Oromia.
    expect(names(result)).toEqual(['Bole', 'Kality', 'Mekelle', 'Adama']);
  });

  it('the list query refuses an unknown region', async () => {
    const errors = await validate(
      plainToInstance(CityListQueryDto, { region: 'Atlantis' }),
    );
    expect(errors.map((e) => e.property)).toEqual(['region']);
    expect(
      await validate(plainToInstance(CityListQueryDto, { region: 'Oromia' })),
    ).toEqual([]);
  });

  it('the summary counts cities, regions, active terminals and active routes', async () => {
    const active = randomUUID();
    const inactive = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId",
                          "destinationCityId", "destinationTerminalId", distance, "isActive")
      VALUES (${active}::uuid, ${ids.company1}::uuid, ${ids.cityAdama}::uuid,
              ${ids.terminalAdama}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalBole}::uuid,
              99, true),
             (${inactive}::uuid, ${ids.company1}::uuid, ${ids.cityAddis}::uuid,
              ${ids.terminalBole}::uuid, ${ids.cityMekelle}::uuid,
              ${ids.terminalLamberet}::uuid, 780, false)`;
    try {
      expect(await s.city.cityStats()).toEqual({
        totalCities: 4,
        regionsCovered: 3,
        totalRegions: 13,
        // Bole (two terminals, one active) and Adama; Kality and Mekelle have none.
        citiesWithTerminals: 2,
        // The inactive route to Mekelle does not count.
        citiesOnRoutes: 2,
      });
    } finally {
      await prisma.$executeRaw`DELETE FROM routes WHERE id IN (${active}::uuid, ${inactive}::uuid)`;
    }
  });

  it('the summary is for super admins only; the list stays public', () => {
    const reflector = new Reflector();
    const proto = CityController.prototype as unknown as Record<
      string,
      unknown
    >;
    const stats = proto.cityStats as (...args: never[]) => unknown;
    expect(Reflect.getMetadata(GUARDS_METADATA, stats) as unknown[]).toEqual([
      AccessTokenJWTGuard,
      AccessGuard,
    ]);
    expect(reflector.get<unknown>(ACCESS_KEY, stats)).toEqual({
      realms: ['SYSTEM'],
      roles: ['SUPER_ADMIN'],
      mode: 'AND',
    });
    const list = proto.findAll as (...args: never[]) => unknown;
    expect(Reflect.getMetadata(GUARDS_METADATA, list)).toBeUndefined();
  });
});

describe('Register city page: name rules', () => {
  it('the create body trims the name and refuses a blank or too long one', async () => {
    const dto = plainToInstance(CreateCityDTO, {
      region: 'Oromia',
      cityName: '  Bishoftu  ',
    });
    expect(dto.cityName).toBe('Bishoftu');
    expect(await validate(dto)).toEqual([]);
    for (const cityName of ['   ', 'x'.repeat(101), 42]) {
      const errors = await validate(
        plainToInstance(CreateCityDTO, { region: 'Oromia', cityName }),
      );
      expect(errors.map((e) => e.property)).toEqual(['cityName']);
    }
    const errors = await validate(
      plainToInstance(CreateCityDTO, {
        region: 'South Ethiopia',
        cityName: 'Wolaita',
      }),
    );
    expect(errors.map((e) => e.property)).toEqual(['region']);
  });

  it('a name already in the region, in any letter case, is a 409 naming it', async () => {
    expect(
      await errorOf(() =>
        s.city.create(ids.admin, { region: REGION.OROMIA, cityName: 'ADAMA' }),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'Adama is already registered in Oromia.',
    });
  });

  it('the same name in another region is allowed, and records its creator', async () => {
    const created = await s.city.create(ids.admin, {
      region: REGION.AMHARA,
      cityName: 'Adama',
    });
    expect(created).toMatchObject({
      region: 'Amhara',
      cityName: 'Adama',
      createdByUser: { id: ids.admin },
    });
    await prisma.city.delete({ where: { id: created.id } });
  });
});

describe('Edit city page: one city, rename and region change', () => {
  const actor = { userId: ids.admin, role: 'SUPER_ADMIN' };
  const auditFor = (entityId: string) =>
    prisma.auditLog.findMany({
      where: { entityType: 'city', entityId },
      orderBy: { createdAt: 'asc' },
    });

  it('the update body takes either field, trimmed, with the create rules', async () => {
    expect(await validate(plainToInstance(UpdateCityDTO, {}))).toEqual([]);
    const dto = plainToInstance(UpdateCityDTO, { cityName: '  Bahir Dar ' });
    expect(dto.cityName).toBe('Bahir Dar');
    expect(await validate(dto)).toEqual([]);
    for (const cityName of ['   ', 'x'.repeat(101), 42]) {
      const errors = await validate(
        plainToInstance(UpdateCityDTO, { cityName }),
      );
      expect(errors.map((e) => e.property)).toEqual(['cityName']);
    }
    const errors = await validate(
      plainToInstance(UpdateCityDTO, { region: 'South Ethiopia' }),
    );
    expect(errors.map((e) => e.property)).toEqual(['region']);
  });

  it('one city comes with its active route and terminal counts', async () => {
    const active = randomUUID();
    const inactive = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId",
                          "destinationCityId", "destinationTerminalId", distance, "isActive")
      VALUES (${active}::uuid, ${ids.company1}::uuid, ${ids.cityAddis}::uuid,
              ${ids.terminalBole}::uuid, ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid,
              99, true),
             (${inactive}::uuid, ${ids.company1}::uuid, ${ids.cityAdama}::uuid,
              ${ids.terminalAdama}::uuid, ${ids.cityMekelle}::uuid,
              ${ids.terminalLamberet}::uuid, 700, false)`;
    try {
      expect(await s.city.findOne(ids.cityAdama)).toMatchObject({
        id: ids.cityAdama,
        region: 'Oromia',
        cityName: 'Adama',
        // Arriving counts as well as leaving; the inactive route does not.
        usage: { activeRoutes: 1, activeTerminals: 1 },
      });
    } finally {
      await prisma.$executeRaw`DELETE FROM routes WHERE id IN (${active}::uuid, ${inactive}::uuid)`;
    }
    expect(await s.city.findOne(randomUUID())).toBeNull();
  });

  it('renames and moves a city, audited; a name taken in the region is a 409', async () => {
    const city = await s.city.create(ids.admin, {
      region: REGION.OROMIA,
      cityName: 'Bishoftu',
    });
    try {
      // Another city's name, any letter case.
      expect(
        await errorOf(() =>
          s.city.update(city.id, { cityName: 'ADAMA' }, actor),
        ),
      ).toEqual({
        error: 'ConflictException',
        status: 409,
        message: 'Adama is already registered in Oromia.',
      });
      // Its own name in another letter case is a rename, not a duplicate.
      expect(
        await s.city.update(city.id, { cityName: 'bishoftu' }, actor),
      ).toMatchObject({ region: 'Oromia', cityName: 'bishoftu' });
      // Moving to a region where the name is free.
      expect(
        await s.city.update(
          city.id,
          { region: REGION.AMHARA, cityName: 'Debre Zeyit' },
          actor,
        ),
      ).toMatchObject({ region: 'Amhara', cityName: 'Debre Zeyit' });

      const saved = await prisma.city.findUniqueOrThrow({
        where: { id: city.id },
      });
      expect(saved.updatedById).toBe(ids.admin);

      const entries = await auditFor(city.id);
      expect(
        entries.map((e) => ({
          action: e.action,
          actorId: e.actorId,
          actorRole: e.actorRole,
          details: e.details,
        })),
      ).toEqual([
        {
          action: 'city.updated',
          actorId: ids.admin,
          actorRole: 'SUPER_ADMIN',
          details: { fields: ['cityName'] },
        },
        {
          action: 'city.updated',
          actorId: ids.admin,
          actorRole: 'SUPER_ADMIN',
          details: {
            fields: ['cityName', 'region'],
            regionFrom: 'Oromia',
            regionTo: 'Amhara',
          },
        },
      ]);

      // Nothing changed: the city as it is, and no entry.
      expect(
        await s.city.update(
          city.id,
          { region: REGION.AMHARA, cityName: 'Debre Zeyit' },
          actor,
        ),
      ).toMatchObject({ cityName: 'Debre Zeyit' });
      expect(await s.city.update(city.id, {}, actor)).toMatchObject({
        cityName: 'Debre Zeyit',
      });
      expect(await auditFor(city.id)).toHaveLength(2);
    } finally {
      await prisma.city.delete({ where: { id: city.id } });
    }
  });

  it('an unknown city is a 404', async () => {
    expect(
      await errorOf(() =>
        s.city.update(randomUUID(), { cityName: 'Nowhere' }, actor),
      ),
    ).toMatchObject({ error: 'NotFoundException', status: 404 });
  });

  it('reading and editing one city are for super admins only', () => {
    const reflector = new Reflector();
    const proto = CityController.prototype as unknown as Record<
      string,
      unknown
    >;
    for (const name of ['findOne', 'update']) {
      const handler = proto[name] as (...args: never[]) => unknown;
      expect(
        Reflect.getMetadata(GUARDS_METADATA, handler) as unknown[],
      ).toEqual([AccessTokenJWTGuard, AccessGuard]);
      expect(reflector.get<unknown>(ACCESS_KEY, handler)).toEqual({
        realms: ['SYSTEM'],
        roles: ['SUPER_ADMIN'],
        mode: 'AND',
      });
    }
  });
});

// ---------------------------------------------------------------- terminals

describe('Terminals page: search, filters and summary', () => {
  // Seed: Bole Terminal (city "Bole", Addis Ababa; active; sub city Bole, woreda
  // 03; GPS; phone and email), Lamberet (Bole; inactive), Adama Main (Adama,
  // Oromia; active), Floating (no city; active).
  const query = (over: Partial<TerminalListQueryDto> = {}) =>
    Object.assign(new TerminalListQueryDto(), { limit: 50, ...over });
  const idsOf = async (over: Partial<TerminalListQueryDto>) =>
    (await s.terminals.findAllTerminals(query(over))).data
      .map((t) => t.id)
      .sort();
  const sorted = (...list: string[]) => [...list].sort();

  it('the search matches name, city, region, sub city, woreda and contact', async () => {
    // "bole": the Bole Terminal by name, Lamberet by its city's name.
    expect(await idsOf({ search: 'BOLE' })).toEqual(
      sorted(ids.terminalBole, ids.terminalLamberet),
    );
    expect(await idsOf({ search: '03' })).toEqual([ids.terminalBole]);
    expect(await idsOf({ search: 'oromia' })).toEqual([ids.terminalAdama]);
    expect(await idsOf({ search: 'example.com' })).toEqual([ids.terminalBole]);
    expect(await idsOf({ search: '0911222' })).toEqual([ids.terminalBole]);
    // LIKE wildcards are matched as text.
    expect(await idsOf({ search: '%' })).toEqual([]);
    expect(await idsOf({ search: '_' })).toEqual([]);
  });

  it('the region, city and status filters narrow the list, with the search', async () => {
    expect(await idsOf({ region: REGION.ADDIS_ABABA })).toEqual(
      sorted(ids.terminalBole, ids.terminalLamberet),
    );
    expect(await idsOf({ cityId: ids.cityAdama })).toEqual([ids.terminalAdama]);
    expect(await idsOf({ status: 'inactive' })).toEqual([ids.terminalLamberet]);
    expect(
      await idsOf({ region: REGION.ADDIS_ABABA, status: 'active' }),
    ).toEqual([ids.terminalBole]);
    expect(await idsOf({ status: 'active', search: 'bole' })).toEqual([
      ids.terminalBole,
    ]);
    const page = await s.terminals.findAllTerminals(
      query({ status: 'active' }),
    );
    expect(page.meta.totalItems).toBe(3);
  });

  it('the list query refuses an unknown status, region or city id', async () => {
    const errors = await validate(
      plainToInstance(TerminalListQueryDto, {
        status: 'gone',
        region: 'Atlantis',
        cityId: 'x',
      }),
    );
    expect(errors.map((e) => e.property).sort()).toEqual([
      'cityId',
      'region',
      'status',
    ]);
    expect(
      await validate(
        plainToInstance(TerminalListQueryDto, {
          status: 'active',
          region: 'Oromia',
          cityId: ids.cityAdama,
        }),
      ),
    ).toEqual([]);
  });

  it('the summary counts terminals, cities, regions, GPS and contacts', async () => {
    expect(await s.terminals.terminalStats()).toEqual({
      totalTerminals: 4,
      activeTerminals: 3,
      // Floating has no city.
      citiesCovered: 2,
      regionsCovered: 2,
      gpsMapped: 1,
      withContact: 1,
    });
  });

  it('the summary is for super admins only', () => {
    const handler = (
      TerminalsController.prototype as unknown as Record<string, unknown>
    ).terminalStats as (...args: never[]) => unknown;
    expect(
      Reflect.getMetadata(GUARDS_METADATA, TerminalsController) as unknown[],
    ).toEqual([AccessTokenJWTGuard, AccessGuard]);
    expect(new Reflector().get<unknown>(ACCESS_KEY, handler)).toEqual({
      realms: ['SYSTEM'],
      roles: ['SUPER_ADMIN'],
      mode: 'AND',
    });
  });
});

describe('TerminalsService', () => {
  it('findAllTerminals: defaults', async () => {
    expect(norm(await s.terminals.findAllTerminals(page()))).toMatchSnapshot();
  });

  it('findAllTerminals: search is case-insensitive', async () => {
    expect(
      norm(await s.terminals.findAllTerminals(page({ search: 'bole' }))),
    ).toMatchSnapshot();
  });

  it('findAllTerminals: name ASC, limit 2', async () => {
    expect(
      norm(
        await s.terminals.findAllTerminals(
          page({ limit: 2, sortBy: 'name', sortOrder: 'ASC' }),
        ),
      ),
    ).toMatchSnapshot();
  });

  it('getTerminalsByCityId: active terminals of the city with the city', async () => {
    const list = await s.terminals.getTerminalsByCityId(ids.cityAddis);
    expect(sortBy(normRows(list), (t) => String(t.name))).toMatchSnapshot();
  });

  it('getTerminalById: found and not found', async () => {
    expect(
      norm(await s.terminals.getTerminalById(ids.terminalBole)),
    ).toMatchSnapshot();
    expect(await s.terminals.getTerminalById(randomUUID())).toBeNull();
  });

  it('create: returns the saved terminal', async () => {
    const created = await s.terminals.create({
      cityId: ids.cityMekelle,
      name: 'Mekelle Bus Station',
      phone: '0914000000',
      subCity: 'Hawelti',
      woreda: '01',
      latitude: '13.49',
      longitude: '39.47',
    });
    expect(norm(created)).toMatchSnapshot();
  });

  it('update: returns a list with the updated terminal (no city)', async () => {
    const updated = await s.terminals.update(ids.terminalAdama, {
      cityId: ids.cityAdama,
      name: 'Adama Central',
      phone: '0922000000',
      latitude: '8.54',
      longitude: '39.27',
    });
    expect(norm(updated)).toMatchSnapshot();
    expect(
      norm(await s.terminals.getTerminalById(ids.terminalAdama)),
    ).toMatchSnapshot();
  });

  it('update: name used by a terminal in another city is rejected', async () => {
    expect(
      await errorOf(() =>
        s.terminals.update(ids.terminalAdama, {
          cityId: ids.cityAdama,
          name: 'BOLE terminal',
        }),
      ),
    ).toMatchSnapshot();
  });

  it('toggleTerminalStatus: flips isActive; unknown id is 404', async () => {
    expect(
      norm(await s.terminals.toggleTerminalStatus(ids.terminalLamberet)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.terminals.toggleTerminalStatus(randomUUID())),
    ).toMatchSnapshot();
  });

  it('update: a same-named terminal without a city does not block the update', async () => {
    const updated = await s.terminals.update(ids.terminalAdama, {
      cityId: ids.cityAdama,
      name: 'floating',
    });
    expect(norm(updated)).toMatchSnapshot();
  });

  it('update: unknown id returns an empty list', async () => {
    const result = await s.terminals.update(randomUUID(), {
      cityId: ids.cityAdama,
      name: 'Nowhere',
    });
    expect(norm(result)).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- cancellation policies

describe('CancellationPolicyService', () => {
  it('findAll: every company, then one company', async () => {
    const all = normPage(await s.policies.findAllCancellationPolicies(page()));
    expect({ ...all, data: all.data.map(sortTiers) }).toMatchSnapshot();

    const one = normPage(
      await s.policies.findAllCancellationPolicies(page(), ids.company1),
    );
    expect({ ...one, data: one.data.map(sortTiers) }).toMatchSnapshot();
  });

  it('getCancellationPolicyById: company scope', async () => {
    expect(
      sortTiers(
        normRow(
          await s.policies.getCancellationPolicyById(ids.policy1, ids.company1),
        ),
      ),
    ).toMatchSnapshot();
    expect(
      await s.policies.getCancellationPolicyById(ids.policy1, ids.company2),
    ).toBeNull();
    expect(
      sortTiers(
        normRow(
          await s.policies.getCancellationPolicyById(ids.policy1, undefined),
        ),
      ),
    ).toMatchSnapshot();
  });

  it('create: disables the company policies and returns the new one with tiers', async () => {
    const created = await s.policies.createCancellationPolicy({
      companyId: ids.company1,
      description: 'Holiday',
      tiers: [
        {
          hoursBeforeDeparture: 48,
          timeWindowLabel: '2 days',
          refundPercentage: 90,
        },
        {
          hoursBeforeDeparture: 0.5,
          timeWindowLabel: '30 minutes',
          refundPercentage: 10,
        },
      ],
    });
    expect(sortTiers(normRow(created))).toMatchSnapshot();

    const after = normPage(
      await s.policies.findAllCancellationPolicies(page(), ids.company1),
    );
    expect(
      after.data.map((p) => ({
        description: p.description,
        enabled: p.enabled,
      })),
    ).toMatchSnapshot();
  });

  it('update: creates a new enabled policy without description', async () => {
    const updated = await s.policies.updateCancellationPolicy({
      companyId: ids.company2,
      id: ids.policy2,
      tiers: [
        {
          hoursBeforeDeparture: 12,
          timeWindowLabel: '12 hours',
          refundPercentage: 70,
        },
      ],
    });
    expect(sortTiers(normRow(updated))).toMatchSnapshot();
  });

  it('create: an invalid tier fails with 400 (F52; was a plain 500) and leaves nothing behind', async () => {
    const before = await prisma.cancellationPolicy.findMany({
      where: { companyId: ids.company2 },
      orderBy: { createdAt: 'asc' },
      select: { id: true, enabled: true },
    });
    const err = await errorOf(() =>
      s.policies.createCancellationPolicy({
        companyId: ids.company2,
        description: 'Broken',
        tiers: [
          {
            hoursBeforeDeparture: 'abc' as unknown as number,
            timeWindowLabel: 'x',
            refundPercentage: 1,
          },
        ],
      }),
    );
    // F52: checked before anything is written
    expect(err).toMatchObject({
      error: 'BadRequestException',
      status: 400,
    });
    const after = await prisma.cancellationPolicy.findMany({
      where: { companyId: ids.company2 },
      orderBy: { createdAt: 'asc' },
      select: { id: true, enabled: true },
    });
    expect(after).toEqual(before);
  });
});

// ---------------------------------------------------------------- intentional changes

describe('Changes made during the Prisma port (step 4a)', () => {
  it('city search works (TypeORM searched a missing column and failed with 500)', async () => {
    const result = normPage(await s.city.findAll(page({ search: 'ADA' })));
    expect(result.data.map((c) => c.cityName)).toEqual(['Adama']);
    expect(result.meta.totalItems).toBe(1);
  });

  it('duplicate city is 409 (TypeORM returned 500)', async () => {
    expect(
      await errorOf(() =>
        s.city.create(ids.admin, { region: REGION.OROMIA, cityName: 'Adama' }),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      // Since the register city page: checked before the insert, naming the city.
      message: 'Adama is already registered in Oromia.',
    });
  });

  it('city create does not return user secrets (audit F13 / D7)', async () => {
    const created = await s.city.create(ids.admin, {
      region: REGION.SIDAMA,
      cityName: 'Hawassa',
    });
    for (const user of [created.createdByUser, created.updatedByUser]) {
      expect(user?.id).toBe(ids.admin);
      expect(user).not.toHaveProperty('password');
      expect(user).not.toHaveProperty('passwordHistory');
      expect(user).not.toHaveProperty('fanNumber');
    }
  });

  it('unknown sortBy is 400 (TypeORM put it into the SQL and failed with 500)', async () => {
    const bad = page({ sortBy: 'createdAt; DROP TABLE cities' });
    for (const call of [
      () => s.city.findAll(bad),
      () => s.terminals.findAllTerminals(bad),
      () => s.policies.findAllCancellationPolicies(bad),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        error: 'BadRequestException',
        status: 400,
      });
    }
  });

  it('a tier id in the request cannot modify an existing tier', async () => {
    // Not in the DTO, but the request body is not stripped below `tiers`.
    const injected: CancellationPolicyTierDTO & { id: string } = {
      id: ids.tier2a,
      hoursBeforeDeparture: 3,
      timeWindowLabel: 'x',
      refundPercentage: 5,
    };
    await s.policies.createCancellationPolicy({
      companyId: ids.company1,
      description: 'Injected id',
      tiers: [injected],
    });
    const tier = await prisma.cancellationPolicyTier.findUnique({
      where: { id: ids.tier2a },
    });
    expect(tier?.policy_tier_id).toBe(ids.policy2);
    expect(tier?.refundPercentage.toFixed(2)).toBe('100.00');
  });

  it('null companyId means no company filter, as in TypeORM', async () => {
    const found = await s.policies.getCancellationPolicyById(ids.policy1, null);
    expect(found?.id).toBe(ids.policy1);
  });

  it('missing companyId fails without disabling any policy', async () => {
    const enabledBefore = await prisma.cancellationPolicy.count({
      where: { enabled: true },
    });
    expect(
      await errorOf(() =>
        s.policies.createCancellationPolicy({
          companyId: undefined as unknown as string,
          description: 'No company',
          tiers: [],
        }),
      ),
    ).toMatchObject({
      error: 'BadRequestException',
      status: 400,
      message: 'companyId is required.',
    });
    expect(
      await prisma.cancellationPolicy.count({ where: { enabled: true } }),
    ).toBe(enabledBefore);
  });
});

// ---------------------------------------------------------------- F15

/** The terminals routes only a super admin may call (the admin pages). */
const SUPER_ADMIN_ROUTES = [
  'terminalStats',
  'changeTerminalStatus',
  'terminalStatusHistory',
  'terminalOperators',
];

describe('F15: the terminals API checks its access rules', () => {
  it('the controller runs the JWT and access guards', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, TerminalsController) as unknown[],
    ).toEqual([AccessTokenJWTGuard, AccessGuard]);
  });

  it('every route keeps its declared rule: super admins and company admins', () => {
    const reflector = new Reflector();
    const proto = TerminalsController.prototype as unknown as Record<
      string,
      unknown
    >;
    // The super admin's routes are tested with the terminals pages.
    const routes = Object.getOwnPropertyNames(proto).filter(
      (name) => name !== 'constructor' && !SUPER_ADMIN_ROUTES.includes(name),
    );
    expect(routes.length).toBe(6);
    for (const name of routes) {
      const handler = Object.getOwnPropertyDescriptor(proto, name)?.value as (
        ...args: never[]
      ) => unknown;
      expect({
        name,
        rule: reflector.get<unknown>(ACCESS_KEY, handler),
      }).toEqual({
        name,
        rule: {
          realms: ['SYSTEM', 'TRANSPORT_COMPANY'],
          roles: ['SUPER_ADMIN', 'COMPANY_ADMIN'],
          mode: 'AND',
        },
      });
    }
  });
});

// ---------------------------------------------------------------- F52
describe('F52: cancellation policies are validated and edited as versions (TC10, BR13)', () => {
  const tier = (
    hoursBeforeDeparture: number,
    refundPercentage: number,
    timeWindowLabel = `${hoursBeforeDeparture} hours`,
  ) => ({ hoursBeforeDeparture, refundPercentage, timeWindowLabel });
  const enabledOf = (companyId: string) =>
    prisma.cancellationPolicy.findMany({
      where: { companyId, enabled: true },
      select: { id: true, description: true },
    });
  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };

  it('the DTO validates each tier, the tier count and the ranges', async () => {
    const errors = async (body: object) => {
      const dto = plainToInstance(CreateCancellationPolicyDTO, body);
      const found = await validate(dto, { whitelist: true });
      const flat = (list: typeof found, path = ''): string[] =>
        list.flatMap((e) => [
          ...Object.keys(e.constraints ?? {}).map(
            (c) => `${path}${e.property}:${c}`,
          ),
          ...flat(e.children ?? [], `${path}${e.property}.`),
        ]);
      return flat(found);
    };
    expect(await errors({ tiers: [tier(24, 80), tier(2, 50)] })).toEqual([]);
    expect(await errors({})).toContain('tiers:arrayMinSize');
    expect(await errors({ tiers: [] })).toEqual(['tiers:arrayMinSize']);
    expect(
      await errors({ tiers: Array.from({ length: 11 }, (_, i) => tier(i, 0)) }),
    ).toEqual(['tiers:arrayMaxSize']);
    expect(await errors({ tiers: [tier(24, 150)] })).toEqual([
      'tiers.0.refundPercentage:max',
    ]);
    expect(await errors({ tiers: [tier(-1, 50)] })).toEqual([
      'tiers.0.hoursBeforeDeparture:min',
    ]);
    expect(await errors({ tiers: [tier(1000, 50)] })).toEqual([
      'tiers.0.hoursBeforeDeparture:max',
    ]);
    expect(await errors({ tiers: [tier(1.234, 50)] })).toEqual([
      'tiers.0.hoursBeforeDeparture:isNumber',
    ]);
    expect(await errors({ tiers: [tier(24, 50, '   ')] })).toEqual([
      'tiers.0.timeWindowLabel:isNotEmpty',
    ]);
    expect(
      await errors({ tiers: [{ ...tier(24, 50), refundPercentage: '50' }] }),
    ).toContain('tiers.0.refundPercentage:isNumber');
    expect(await errors({ tiers: [tier(24, 50)], companyId: 'x' })).toEqual([
      'companyId:isUuid',
    ]);
  });

  it('the service refuses equal hours and a refund that rises closer to departure, and sorts the tiers', async () => {
    expect(checkTiers([tier(2, 50), tier(48, 90), tier(24, 50)])).toEqual([
      tier(48, 90),
      tier(24, 50),
      tier(2, 50),
    ]);
    expect(
      await failure(() =>
        Promise.resolve().then(() => checkTiers([tier(24, 80), tier(24, 50)])),
      ),
    ).toEqual({
      status: 400,
      message: 'Two tiers start at 24 hours before departure.',
    });
    expect(
      await failure(() =>
        Promise.resolve().then(() => checkTiers([tier(48, 50), tier(2, 80)])),
      ),
    ).toEqual({
      status: 400,
      message:
        'A tier closer to departure cannot refund more: 2 hours refunds 80% but 48 hours refunds 50%.',
    });
    expect(
      await failure(() => Promise.resolve().then(() => checkTiers([]))),
    ).toEqual({
      status: 400,
      message: 'A cancellation policy needs 1 to 10 tiers.',
    });
    expect(
      (
        await failure(() =>
          Promise.resolve().then(() => checkTiers([tier(24, 100.5)])),
        )
      ).status,
    ).toBe(400);
  });

  it('create stores the tiers furthest first, leaves one enabled policy, and refuses an unknown company', async () => {
    const created = await s.policies.createCancellationPolicy({
      companyId: ids.company1,
      description: 'F52',
      tiers: [tier(2, 40, ' 2 hours '), tier(24, 80)],
    });
    expect(
      created.tiers.map((t) => [
        t.hoursBeforeDeparture,
        t.refundPercentage,
        t.timeWindowLabel,
      ]),
    ).toEqual([
      ['24.00', '80.00', '24 hours'],
      ['2.00', '40.00', '2 hours'],
    ]);
    expect(await enabledOf(ids.company1)).toEqual([
      { id: created.id, description: 'F52' },
    ]);
    expect(
      await failure(() =>
        s.policies.createCancellationPolicy({
          companyId: randomUUID(),
          tiers: [tier(24, 80)],
        }),
      ),
    ).toEqual({ status: 404, message: 'Company not found.' });
  });

  it('concurrent saves for one company leave exactly one enabled policy', async () => {
    const results = await Promise.all(
      [1, 2, 3].map((n) =>
        s.policies.createCancellationPolicy({
          companyId: ids.company1,
          description: `Race ${n}`,
          tiers: [tier(n, 10)],
        }),
      ),
    );
    const enabled = await enabledOf(ids.company1);
    expect(enabled).toHaveLength(1);
    expect(results.map((r) => r.id)).toContain(enabled[0].id);
  });

  it('edit creates a new version of the enabled policy and keeps the old one for its bookings', async () => {
    const [current] = await enabledOf(ids.company1);
    const oldTiers = await prisma.cancellationPolicyTier.findMany({
      where: { policy_tier_id: current.id },
    });
    const v2 = await s.policies.updateCancellationPolicy({
      id: current.id,
      companyId: ids.company1,
      tiers: [tier(12, 60)],
    });
    expect(v2.id).not.toBe(current.id);
    expect(v2.description).toBe(current.description); // kept
    expect(await enabledOf(ids.company1)).toEqual([
      { id: v2.id, description: current.description },
    ]);
    expect(
      await prisma.cancellationPolicyTier.findMany({
        where: { policy_tier_id: current.id },
      }),
    ).toEqual(oldTiers);

    // the super admin (no company scope), with a new description
    const v3 = await s.policies.updateCancellationPolicy({
      id: v2.id,
      companyId: undefined,
      description: 'Summer',
      tiers: [tier(12, 60)],
    });
    expect(v3.description).toBe('Summer');

    // a replaced version, another company's policy, an unknown id
    expect(
      await failure(() =>
        s.policies.updateCancellationPolicy({
          id: v2.id,
          companyId: ids.company1,
          tiers: [tier(12, 60)],
        }),
      ),
    ).toEqual({
      status: 409,
      message:
        "Only the company's current cancellation policy can be edited; this one has been replaced.",
    });
    for (const id of [v3.id, randomUUID()]) {
      expect(
        await failure(() =>
          s.policies.updateCancellationPolicy({
            id,
            companyId: ids.company2,
            tiers: [tier(12, 60)],
          }),
        ),
      ).toEqual({ status: 404, message: 'Cancellation policy not found.' });
    }
    // invalid tiers change nothing
    expect(
      (
        await failure(() =>
          s.policies.updateCancellationPolicy({
            id: v3.id,
            companyId: ids.company1,
            tiers: [tier(12, 60), tier(12, 50)],
          }),
        )
      ).status,
    ).toBe(400);
    expect(await enabledOf(ids.company1)).toEqual([
      { id: v3.id, description: 'Summer' },
    ]);
  });

  it('the database allows one enabled policy per company', async () => {
    const e = await errorOf(
      () =>
        prisma.$executeRaw`
        INSERT INTO cancellation_policies ("companyId", enabled) VALUES (${ids.company1}::uuid, true)`,
    );
    expect(JSON.stringify(e)).toContain(
      'UQ_cancellation_policies_enabled_company',
    );
    await prisma.$executeRaw`
      INSERT INTO cancellation_policies ("companyId", enabled) VALUES (${ids.company1}::uuid, false)`;
  });
});

describe('Cancellation policy pages: drafts, status, list filters, stats and access (2026-12-27)', () => {
  const company = randomUUID();
  const other = randomUUID();
  const tier = (hoursBeforeDeparture: number, refundPercentage: number) => ({
    hoursBeforeDeparture,
    refundPercentage,
    timeWindowLabel: `${hoursBeforeDeparture}hrs`,
  });
  const enabledIds = async (companyId: string) =>
    (
      await prisma.cancellationPolicy.findMany({
        where: { companyId, enabled: true },
        select: { id: true },
      })
    ).map((p) => p.id);
  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  const policy: Record<string, string> = {};

  beforeAll(async () => {
    for (const [id, lic] of [
      [company, 'LIC-POL-1'],
      [other, 'LIC-POL-2'],
    ] as const) {
      await prisma.$executeRaw`
        INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                         status, "commissionValue", settings, "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${lic}, ${lic}, '0911111111', 'Addis Ababa', 'Addis Ababa',
                'ACTIVE', 7.5, '{"maxSeats":10}'::json, now(), now())`;
    }
  });

  it('the bodies: create takes an optional boolean enabled; status a boolean and a note; the list a status', async () => {
    const errors = async (cls: new () => object, body: object) =>
      (await validate(plainToInstance(cls, body), { whitelist: true })).map(
        (e) => `${e.property}:${Object.keys(e.constraints ?? {}).join(',')}`,
      );
    expect(
      await errors(CreateCancellationPolicyDTO, {
        enabled: false,
        tiers: [tier(24, 80)],
      }),
    ).toEqual([]);
    expect(
      await errors(CreateCancellationPolicyDTO, {
        enabled: 'no',
        tiers: [tier(24, 80)],
      }),
    ).toEqual(['enabled:isBoolean']);
    expect(
      await errors(UpdateCancellationPolicyStatusDto, { enabled: true }),
    ).toEqual([]);
    expect(
      await errors(UpdateCancellationPolicyStatusDto, {
        enabled: 'true',
        note: '   ',
      }),
    ).toEqual(['enabled:isBoolean', 'note:isNotEmpty']);
    expect(
      await errors(CancellationPolicyListQueryDto, { status: 'inactive' }),
    ).toEqual([]);
    expect(
      await errors(CancellationPolicyListQueryDto, { status: 'all' }),
    ).toEqual(['status:isIn']);
  });

  it('a draft is saved inactive and leaves the active policy alone; only the active policy is edited', async () => {
    const active = await s.policies.createCancellationPolicy({
      companyId: company,
      description: 'Standard schedule',
      tiers: [tier(2, 0), tier(48, 95), tier(24, 80)],
    });
    policy.active = active.id;
    const draft = await s.policies.createCancellationPolicy({
      companyId: company,
      description: 'Holiday draft',
      enabled: false,
      tiers: [tier(12, 50), tier(72, 100)],
    });
    policy.draft = draft.id;
    expect(draft.enabled).toBe(false);
    expect(draft.tiers.map((t) => t.hoursBeforeDeparture)).toEqual([
      '72.00',
      '12.00',
    ]);
    expect(await enabledIds(company)).toEqual([active.id]);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: draft.id, action: 'cancellation_policy.created' },
    });
    expect(audit.details).toEqual({ tiers: 2, enabled: false });
    expect(
      await failure(() =>
        s.policies.updateCancellationPolicy({
          id: draft.id,
          companyId: company,
          tiers: [tier(24, 80)],
        }),
      ),
    ).toEqual({
      status: 409,
      message:
        "Only the company's current cancellation policy can be edited; this one has been replaced.",
    });
  });

  it('activating a policy deactivates the current one; the same status is a 409; another company is a 404', async () => {
    const activated = await s.policies.setPolicyStatus({
      id: policy.draft,
      enabled: true,
      companyId: company,
      note: '  Holiday season  '.trim(),
    });
    expect(activated.enabled).toBe(true);
    expect(activated.tiers.map((t) => t.timeWindowLabel)).toEqual([
      '72hrs',
      '12hrs',
    ]);
    expect(await enabledIds(company)).toEqual([policy.draft]);
    const entries = await prisma.auditLog.findMany({
      where: {
        action: 'cancellation_policy.status_changed',
        entityId: { in: [policy.draft, policy.active] },
      },
      select: { entityId: true, companyId: true, details: true },
    });
    expect(entries).toEqual(
      expect.arrayContaining([
        {
          entityId: policy.draft,
          companyId: company,
          details: { from: false, to: true, note: 'Holiday season' },
        },
        {
          entityId: policy.active,
          companyId: company,
          details: { from: true, to: false, replacedBy: policy.draft },
        },
      ]),
    );
    expect(entries).toHaveLength(2);
    expect(
      await failure(() =>
        s.policies.setPolicyStatus({
          id: policy.draft,
          enabled: true,
          companyId: company,
        }),
      ),
    ).toEqual({
      status: 409,
      message: 'The cancellation policy is already active.',
    });
    for (const id of [policy.draft, randomUUID()]) {
      expect(
        await failure(() =>
          s.policies.setPolicyStatus({ id, enabled: false, companyId: other }),
        ),
      ).toEqual({ status: 404, message: 'Cancellation policy not found.' });
    }
    expect(await enabledIds(company)).toEqual([policy.draft]);
  });

  it('the list filters by status and searches the description, tier labels and the policy code', async () => {
    const list = (q: Partial<CancellationPolicyListQueryDto>) =>
      s.policies
        .findAllCancellationPolicies(
          { page: 1, limit: 20, ...q } as CancellationPolicyListQueryDto,
          company,
        )
        .then((r) => r.data.map((p) => p.id).sort());
    expect(await list({})).toEqual([policy.active, policy.draft].sort());
    expect(await list({ status: 'active' })).toEqual([policy.draft]);
    expect(await list({ status: 'inactive' })).toEqual([policy.active]);
    expect(await list({ search: 'standard' })).toEqual([policy.active]);
    expect(await list({ search: '72HRS' })).toEqual([policy.draft]);
    expect(
      await list({ search: `pol-${policy.active.slice(0, 4)}` }),
    ).toContain(policy.active);
    expect(await list({ search: '100%' })).toEqual([]);
    expect(await list({ search: 'standard', status: 'active' })).toEqual([]);
    const page = await s.policies.findAllCancellationPolicies(
      { page: 1, limit: 20 } as CancellationPolicyListQueryDto,
      company,
    );
    const standard = page.data.find((p) => p.id === policy.active);
    expect(standard?.tiers.map((t) => t.hoursBeforeDeparture)).toEqual([
      '48.00',
      '24.00',
      '2.00',
    ]);
    const detail = await s.policies.getCancellationPolicyById(
      policy.active,
      company,
    );
    expect(detail?.tiers.map((t) => t.refundPercentage)).toEqual([
      '95.00',
      '80.00',
      '0.00',
    ]);
    expect(
      await s.policies.getCancellationPolicyById(policy.active, other),
    ).toBeNull();
  });

  it('the stats count the policies and read the active tiers; deactivating the only active one leaves none', async () => {
    expect(await s.policies.policyStats(company)).toEqual({
      total: 2,
      active: 1,
      inactive: 1,
      highestRefund: { refundPercentage: '100.00', hoursBeforeDeparture: '72.00' },
      minimumCutoff: { hoursBeforeDeparture: '12.00', refundPercentage: '50.00' },
    });
    await s.policies.setPolicyStatus({
      id: policy.draft,
      enabled: false,
      companyId: company,
    });
    expect(await enabledIds(company)).toEqual([]);
    expect(await s.policies.policyStats(company)).toEqual({
      total: 2,
      active: 0,
      inactive: 2,
      highestRefund: null,
      minimumCutoff: null,
    });
    expect(await s.policies.policyStats(other)).toEqual({
      total: 0,
      active: 0,
      inactive: 0,
      highestRefund: null,
      minimumCutoff: null,
    });
    const all = await s.policies.policyStats(null);
    expect(all.total).toBeGreaterThanOrEqual(2);
  });

  it('sales staff read their company policies; the super admin only reads; company admins change them', () => {
    expect(
      Reflect.getMetadata(
        GUARDS_METADATA,
        CancellationPolicyController,
      ) as unknown[],
    ).toEqual([AccessTokenJWTGuard, AccessGuard]);
    const reflector = new Reflector();
    const proto = CancellationPolicyController.prototype as unknown as Record<
      string,
      unknown
    >;
    const rules = Object.fromEntries(
      Object.getOwnPropertyNames(proto)
        .filter((name) => name !== 'constructor')
        .map((name) => {
          const handler = Object.getOwnPropertyDescriptor(proto, name)
            ?.value as (...args: never[]) => unknown;
          const rule = reflector.get<{ realms: string[]; roles: string[] }>(
            ACCESS_KEY,
            handler,
          );
          return [name, { realms: rule.realms, roles: rule.roles }];
        }),
    );
    const read = ['SUPER_ADMIN', 'COMPANY_ADMIN', 'SALES'];
    // the super admin lists and views; only a company admin changes them
    const write = ['COMPANY_ADMIN'];
    const r = { realms: ['SYSTEM', 'TRANSPORT_COMPANY'], roles: read };
    const w = { realms: ['TRANSPORT_COMPANY'], roles: write };
    expect(rules).toEqual({
      findAllCancellationPolicies: r,
      policyStats: r,
      getBusModelById: r,
      createCancellationPolicy: w,
      updateCancellationPolicy: w,
      setPolicyStatus: w,
    });
  });
});

describe('F51: the cancellation policy changes in this file are in the audit log', () => {
  it('records each action under the changed row and its company', async () => {
    const rows = await prisma.$queryRaw<
      { action: string; entries: number; matched: number; wrong: number }[]
    >`
      SELECT a.action, count(*)::int AS entries, count(e.id)::int AS matched,
             count(*) FILTER (WHERE e.id IS NOT NULL
                                AND a."companyId" IS DISTINCT FROM e."companyId")::int AS wrong
      FROM audit_logs a
      LEFT JOIN cancellation_policies e ON e.id = a."entityId"
      -- This file also records city edits; only policy entries are checked here.
      WHERE a."entityType" = 'cancellation_policy'
      GROUP BY a.action ORDER BY a.action`;
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'cancellation_policy.created',
        'cancellation_policy.updated',
        'cancellation_policy.status_changed',
      ]),
    );
    for (const row of rows) {
      expect({ action: row.action, wrong: row.wrong }).toEqual({
        action: row.action,
        wrong: 0,
      });
      expect(row.matched).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------- terminal pages

describe('Terminal create, edit, detail and manage pages', () => {
  const actor = { userId: ids.admin, role: 'SUPER_ADMIN' };
  const auditFor = (entityId: string) =>
    prisma.auditLog.findMany({
      where: { entityType: 'terminal', entityId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  const made: string[] = [];
  const createTerminal = async (over: Partial<CreateTerminalDTO> = {}) => {
    const created = await s.terminals.create(
      {
        cityId: ids.cityAdama,
        name: `Test Terminal ${made.length + 1}`,
        woreda: '01',
        ...over,
      },
      actor,
    );
    made.push(created.id);
    return created;
  };

  afterAll(async () => {
    // Audit entries are append-only and stay; they hold no names.
    if (made.length > 0) {
      await prisma.terminal.deleteMany({ where: { id: { in: made } } });
    }
  });

  it('the create body takes an optional boolean status; the status body a boolean and a note', async () => {
    const create = (isActive: unknown) =>
      validate(
        plainToInstance(CreateTerminalDTO, {
          cityId: ids.cityAdama,
          name: 'X',
          isActive,
        }),
      );
    expect(await create(undefined)).toEqual([]);
    expect(await create(false)).toEqual([]);
    expect((await create('no')).map((e) => e.property)).toEqual(['isActive']);

    const status = (body: Record<string, unknown>) =>
      plainToInstance(UpdateTerminalStatusDto, body);
    expect(await validate(status({ isActive: false }))).toEqual([]);
    const noted = status({ isActive: true, note: '  Reopened  ' });
    expect(noted.note).toBe('Reopened');
    expect(await validate(noted)).toEqual([]);
    for (const body of [
      {},
      { isActive: 'true' },
      { isActive: true, note: '   ' },
      { isActive: true, note: 'x'.repeat(501) },
    ]) {
      expect((await validate(status(body))).length).toBeGreaterThan(0);
    }
  });

  it('a new terminal starts with the chosen status, recorded with its creator', async () => {
    const active = await createTerminal();
    expect(active.isActive).toBe(true);
    const inactive = await createTerminal({ isActive: false });
    expect(inactive.isActive).toBe(false);
    const entries = await auditFor(inactive.id);
    expect(
      entries.map((e) => ({
        action: e.action,
        actorId: e.actorId,
        details: e.details,
      })),
    ).toEqual([
      {
        action: 'terminal.created',
        actorId: ids.admin,
        details: { isActive: false },
      },
    ]);
  });

  it('an edit is audited with the changed field names only; no change, no entry', async () => {
    const terminal = await createTerminal({
      name: 'Edit Me',
      subCity: 'Kebele',
      latitude: '8.54',
      longitude: '39.27',
      phone: '0911000001',
    });
    const body = {
      cityId: ids.cityAdama,
      name: 'Edit Me',
      subCity: 'Kebele',
      woreda: '01',
      latitude: '8.54',
      longitude: '39.27',
      phone: '0911000001',
    };
    // The same values: the stored "8.54" and the update's 8.54 are equal.
    await s.terminals.update(terminal.id, body, actor);
    expect((await auditFor(terminal.id)).map((e) => e.action)).toEqual([
      'terminal.created',
    ]);

    // A blank sub city and coordinates clear them; null clears the phone.
    await s.terminals.update(
      terminal.id,
      {
        ...body,
        name: 'Edited',
        subCity: undefined,
        latitude: undefined,
        longitude: undefined,
        phone: null as unknown as string,
      },
      actor,
    );
    const saved = await prisma.terminal.findUniqueOrThrow({
      where: { id: terminal.id },
    });
    expect(saved).toMatchObject({
      name: 'Edited',
      phone: null,
      address: { woreda: '01' },
      coordinates: {},
    });
    const entries = await auditFor(terminal.id);
    expect(
      entries.map((e) => ({
        action: e.action,
        actorId: e.actorId,
        details: e.details,
      })),
    ).toEqual([
      {
        action: 'terminal.created',
        actorId: ids.admin,
        details: { isActive: true },
      },
      {
        action: 'terminal.updated',
        actorId: ids.admin,
        details: {
          fields: ['name', 'phone', 'subCity', 'latitude', 'longitude'],
        },
      },
    ]);
  });

  it('the status is set with a note; the same status without one is a 409', async () => {
    const terminal = await createTerminal();
    expect(
      await s.terminals.changeTerminalStatus(
        terminal.id,
        actor,
        false,
        '  Closed for renovation ',
      ),
    ).toMatchObject({
      id: terminal.id,
      isActive: false,
      city: { id: ids.cityAdama, cityName: 'Adama' },
    });
    expect(
      await errorOf(() =>
        s.terminals.changeTerminalStatus(terminal.id, actor, false),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'The terminal is already Inactive.',
    });
    // A note on its own is recorded without a change.
    await s.terminals.changeTerminalStatus(
      terminal.id,
      actor,
      false,
      'Still closed',
    );
    await s.terminals.changeTerminalStatus(terminal.id, actor, true);
    expect(
      (await prisma.terminal.findUniqueOrThrow({ where: { id: terminal.id } }))
        .isActive,
    ).toBe(true);

    const history = await s.terminals.terminalStatusHistory(terminal.id);
    const admin = {
      id: ids.admin,
      firstName: 'Ada',
      lastName: 'Admin',
      role: 'SUPER_ADMIN',
    };
    expect(
      history.map(({ action, isActive, previousIsActive, note, actor }) => ({
        action,
        isActive,
        previousIsActive,
        note,
        actor,
      })),
    ).toEqual([
      {
        action: 'terminal.status_changed',
        isActive: true,
        previousIsActive: false,
        note: null,
        actor: admin,
      },
      {
        action: 'terminal.status_changed',
        isActive: false,
        previousIsActive: false,
        note: 'Still closed',
        actor: admin,
      },
      {
        action: 'terminal.status_changed',
        isActive: false,
        previousIsActive: true,
        note: 'Closed for renovation',
        actor: admin,
      },
      {
        action: 'terminal.created',
        isActive: true,
        previousIsActive: null,
        note: null,
        actor: admin,
      },
    ]);
  });

  it('a terminal made before the manage page gets a creation entry without an actor', async () => {
    const legacy = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO terminals (id, name, "isActive", "cityId", "createdAt", "updatedAt")
      VALUES (${legacy}::uuid, 'Legacy', false, ${ids.cityAdama}::uuid, ${day(7)}, ${day(7)})`;
    made.push(legacy);
    expect(norm(await s.terminals.terminalStatusHistory(legacy))).toEqual([
      {
        id: `created-${legacy}`,
        action: 'terminal.created',
        isActive: false,
        at: day(7).toISOString(),
      },
    ]);
    await s.terminals.changeTerminalStatus(legacy, actor, true);
    const history = await s.terminals.terminalStatusHistory(legacy);
    // Started as the first recorded change found it.
    expect(history.at(-1)).toMatchObject({
      action: 'terminal.created',
      isActive: false,
      actor: null,
    });
  });

  it('an unknown terminal is a 404 for the status, history and operators', async () => {
    const unknown = randomUUID();
    for (const call of [
      () => s.terminals.changeTerminalStatus(unknown, actor, true),
      () => s.terminals.terminalStatusHistory(unknown),
      () => s.terminals.terminalOperators(unknown),
    ]) {
      expect(await errorOf(call)).toMatchObject({
        error: 'NotFoundException',
        status: 404,
      });
    }
  });

  it('the operators are the companies with an active route here or a departure in the next 24 hours', async () => {
    const now = new Date(Date.UTC(2027, 0, 10, 6, 0, 0));
    const hours = (n: number) => new Date(now.getTime() + n * 3600_000);
    const t = {
      model: randomUUID(),
      bus: randomUUID(),
      user: randomUUID(),
      driver: randomUUID(),
      routeOut: randomUUID(),
      routeIn: randomUUID(),
      routeOff: randomUUID(),
      // Sky Bus's own route, bus and driver (a trip's must be its company's).
      route2: randomUUID(),
      bus2: randomUUID(),
      user2: randomUUID(),
      driver2: randomUUID(),
      trips: [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ],
    };
    await prisma.$executeRaw`
      INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                         realm, role, "createdAt", "updatedAt")
      VALUES (${t.user}::uuid, 'Dawit', 'Driver', 'dawit@example.com', '0911000099', 'hash',
              ARRAY['old-hash'], 'TRANSPORT_COMPANY', 'DRIVER', ${day(1)}, ${day(1)}),
             (${t.user2}::uuid, 'Hana', 'Driver', 'hana@example.com', '0911000098', 'hash',
              ARRAY['old-hash'], 'TRANSPORT_COMPANY', 'DRIVER', ${day(1)}, ${day(1)})`;
    await prisma.$executeRaw`
      INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats", class,
                              "seatLayout", enabled, "createdById", "createdAt", "updatedAt")
      VALUES (${t.model}::uuid, 'Coaster', 'Toyota', 2019, 4, 'standard', '[]'::json, true,
              ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
    await prisma.$executeRaw`
      INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", status,
                         "seatLayout", "createdById", "createdAt", "updatedAt")
      VALUES (${t.bus}::uuid, ${ids.company1}::uuid, ${t.model}::uuid, 'AA-T1', 'T1', 'active',
              '[]'::json, ${ids.admin}::uuid, ${day(1)}, ${day(1)}),
             (${t.bus2}::uuid, ${ids.company2}::uuid, ${t.model}::uuid, 'AA-T2', 'T2', 'active',
              '[]'::json, ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
    await prisma.$executeRaw`
      INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass", status,
                           "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn",
                           "createdAt", "updatedAt")
      VALUES (${t.driver}::uuid, ${ids.company1}::uuid, ${t.user}::uuid, 'L-T1', 'C', 'ACTIVE',
              ${ids.admin}::uuid, ${day(1)}, ${day(2)}, ${day(1)}, ${day(1)}),
             (${t.driver2}::uuid, ${ids.company2}::uuid, ${t.user2}::uuid, 'L-T2', 'C', 'ACTIVE',
              ${ids.admin}::uuid, ${day(1)}, ${day(2)}, ${day(1)}, ${day(1)})`;
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId",
                          "destinationCityId", "destinationTerminalId", distance, "isActive")
      VALUES (${t.routeOut}::uuid, ${ids.company1}::uuid, ${ids.cityAddis}::uuid,
              ${ids.terminalBole}::uuid, ${ids.cityAdama}::uuid, ${ids.terminalAdama}::uuid, 99, true),
             (${t.routeIn}::uuid, ${ids.company1}::uuid, ${ids.cityAdama}::uuid,
              ${ids.terminalAdama}::uuid, ${ids.cityAddis}::uuid, ${ids.terminalBole}::uuid, 99, true),
             (${t.routeOff}::uuid, ${ids.company1}::uuid, ${ids.cityAddis}::uuid,
              ${ids.terminalBole}::uuid, ${ids.cityMekelle}::uuid, ${ids.terminalLamberet}::uuid,
              700, false),
             (${t.route2}::uuid, ${ids.company2}::uuid, ${ids.cityAdama}::uuid,
              ${ids.terminalAdama}::uuid, ${ids.cityMekelle}::uuid, ${ids.terminalLamberet}::uuid,
              700, false)`;
    const trips: [string, string, string, Date, string][] = [
      // In the window, from the Bole Terminal.
      [t.trips[0], ids.company1, ids.terminalBole, hours(2), 'scheduled'],
      // After the window.
      [t.trips[1], ids.company1, ids.terminalBole, hours(30), 'scheduled'],
      // Cancelled.
      [t.trips[2], ids.company1, ids.terminalBole, hours(3), 'cancelled'],
      // Another company, delayed: it boards here without a route here.
      [t.trips[3], ids.company2, ids.terminalBole, hours(1), 'delayed'],
      // Leaving another terminal.
      [t.trips[4], ids.company1, ids.terminalAdama, hours(2), 'scheduled'],
    ];
    for (const [id, companyId, from, departure, status] of trips) {
      const own = companyId === ids.company1;
      const route = own ? t.routeOut : t.route2;
      const bus = own ? t.bus : t.bus2;
      const driver = own ? t.driver : t.driver2;
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "baseFare", "currentFare", "totalSeats", "availableSeats", status,
                           "departureTime", "arrivalTime")
        VALUES (${id}::uuid, ${companyId}::uuid, ${route}::uuid, ${bus}::uuid,
                ${driver}::uuid, ${ids.cityAddis}::uuid, ${from}::uuid, ${ids.cityAdama}::uuid,
                ${ids.terminalAdama}::uuid, 100, 100, 4, 4, ${status}::trips_status_enum,
                ${departure}, ${new Date(departure.getTime() + 3 * 3600_000)})`;
    }
    try {
      expect(
        await s.terminals.terminalOperators(ids.terminalBole, now),
      ).toEqual({
        windowHours: 24,
        upcomingDepartures: 2,
        operators: [
          {
            companyId: ids.company1,
            name: 'Selam Bus',
            // City names: the seeded "Bole" city and Adama.
            corridors: ['Adama → Bole', 'Bole → Adama'],
            activeRoutes: 2,
            upcomingDepartures: 1,
          },
          {
            companyId: ids.company2,
            name: 'Sky Bus',
            corridors: [],
            activeRoutes: 0,
            upcomingDepartures: 1,
          },
        ],
      });
      expect(
        await s.terminals.terminalOperators(ids.terminalNoCity, now),
      ).toEqual({ windowHours: 24, upcomingDepartures: 0, operators: [] });
    } finally {
      await prisma.$executeRaw`DELETE FROM trips WHERE id = ANY(${t.trips}::uuid[])`;
      await prisma.$executeRaw`DELETE FROM routes WHERE id IN (${t.routeOut}::uuid, ${t.routeIn}::uuid, ${t.routeOff}::uuid, ${t.route2}::uuid)`;
      await prisma.$executeRaw`DELETE FROM drivers WHERE id IN (${t.driver}::uuid, ${t.driver2}::uuid)`;
      await prisma.$executeRaw`DELETE FROM buses WHERE id IN (${t.bus}::uuid, ${t.bus2}::uuid)`;
      await prisma.$executeRaw`DELETE FROM bus_models WHERE id = ${t.model}::uuid`;
      await prisma.$executeRaw`DELETE FROM users WHERE id IN (${t.user}::uuid, ${t.user2}::uuid)`;
    }
  });

  it('the status, history and operators routes are for super admins only', () => {
    const reflector = new Reflector();
    const proto = TerminalsController.prototype as unknown as Record<
      string,
      unknown
    >;
    for (const name of SUPER_ADMIN_ROUTES) {
      const handler = proto[name] as (...args: never[]) => unknown;
      expect({
        name,
        rule: reflector.get<unknown>(ACCESS_KEY, handler),
      }).toEqual({
        name,
        rule: { realms: ['SYSTEM'], roles: ['SUPER_ADMIN'], mode: 'AND' },
      });
    }
  });
});
