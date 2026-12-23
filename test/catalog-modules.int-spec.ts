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
import { CityService } from 'src/city/city.service';
import { TerminalsService } from 'src/terminals/terminals.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CancellationPolicyService,
  checkTiers,
} from 'src/cancellation-policy/cancellation-policy.service';
import { PaginationDto } from 'src/dto/pagination.dto';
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

// ---------------------------------------------------------------- terminals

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
      message: 'City with this region and name already exists',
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
    const routes = Object.getOwnPropertyNames(proto).filter(
      (name) => name !== 'constructor',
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
      GROUP BY a.action ORDER BY a.action`;
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'cancellation_policy.created',
        'cancellation_policy.updated',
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
