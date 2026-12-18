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
import { CancellationPolicyService } from 'src/cancellation-policy/cancellation-policy.service';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CancellationPolicyTierDTO } from 'src/dto/cancellation-policy-tier.dto';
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

  it('create: an invalid tier fails (an unhandled error: plain 500, F24) and leaves nothing behind', async () => {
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
    // Not a client error: Nest answers 500 without details (was a 502).
    expect(err).toMatchObject({
      error: 'PrismaClientValidationError',
      status: undefined,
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
      error: 'Error',
      status: undefined,
      message: 'companyId is required',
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
