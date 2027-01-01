/**
 * Characterization tests for the user and auth services
 * (PRISMA_MIGRATION_PLAN.md step 4d; the unused UserHandler was removed in step 6). The snapshots were recorded with the TypeORM
 * implementation; the Prisma implementation must produce the same output.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *   npm run test:db:down
 *
 * Normalization is the one used by catalog-modules.int-spec.ts: JSON round trip,
 * seeded ids become labels, other uuids `<uuid>`, dates not seeded here `<date>`,
 * keys with null values dropped, user secrets dropped. Redis is an in-memory fake,
 * SMS (sendSMS and the axios calls in AuthService) are mocks, and JWTs are decoded
 * with their timestamps reduced to a lifetime.
 */
// Time zone: test/support/global-setup.ts sets TZ=UTC (production runs in UTC).
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcrypt';
import { ConfigService } from '@nestjs/config';
import { HttpException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type Redis from 'ioredis';
import { UserService } from 'src/user/user.service';
import { AuthService } from 'src/auth/auth.service';
import { TERMS_VERSION } from 'src/auth/consent';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CreateUserDTO } from 'src/dto/create-user.dto';
import { UpdateUserDTO } from 'src/dto/update-user.dto';
import { StaffListQueryDto } from 'src/dto/staff-list-query.dto';
import { DriverLicenseDTO } from 'src/dto/driver-license.dto';
import { DriverStatus } from 'src/enums/driver-status.enum';
import { ROLE } from 'src/enums/role.enum';
import { REALM } from 'src/enums/realm.enum';
import { Gender } from 'src/enums/gender.enum';
import { PrismaService } from 'src/prisma/prisma.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ExecutionContext } from '@nestjs/common';
import { VerifyOtpDTO } from 'src/dto/verify-otp.dto';
import { JwtStrategy } from 'src/auth/jwt-strategy';
import { RefreshJwtStrategy } from 'src/auth/refresh-token-jwt-strategy';
import { sessionEpochKey, sessionKey } from 'src/auth/sessions';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { ACCESS_KEY } from 'src/decorators/access.decorator';
import { Reflector } from '@nestjs/core';
import { OptionalAccessTokenJWTGuard } from 'src/auth/guard/optional-access-token-jwt.guard';
import { AuthController } from 'src/auth/auth.controller';
import { BookingController } from 'src/booking/booking.controller';
import { UserController } from 'src/user/user.controller';
import { OTPVerifyJWTGuard } from 'src/auth/guard/otp-verify-jwt.guard';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';
import { FakeRedis } from './support/fake-redis';
import { RegisterConfirmDto } from 'src/dto/register.dto';

// sendSMS never throws and resolves to whether the provider accepted it.
const mockedSendSMS = jest.fn((...args: unknown[]) => {
  void args;
  return Promise.resolve(true);
});
jest.mock('src/util/send-message', () => ({
  sendSMS: (...args: unknown[]) => mockedSendSMS(...args),
}));

const mockedAxiosPost = jest.fn((...args: unknown[]) => {
  void args;
  return Promise.resolve({ data: {} });
});
jest.mock('axios', () => ({
  __esModule: true,
  default: { post: (...args: unknown[]) => mockedAxiosPost(...args) },
}));

process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.SMS_URL = 'https://sms.test/send';
process.env.SMS_SHORT_CODE = '1234';
process.env.SMS_AUTHORIZATION = 'test-sms-auth';

// ---------------------------------------------------------------- services under test

interface Services {
  users: UserService;
  auth: AuthService;
}

const jwt = new JwtService({
  secret: 'test-access-secret',
  signOptions: { expiresIn: '1d' },
});
const redis = new FakeRedis();

/** The user's current session epoch (sessions.ts). */
const epochOf = (userId: string) =>
  Number(redis.store.get(sessionEpochKey(userId)) ?? 0);

/** A refresh token as AuthService signs it, for a session the test names. */
function refreshTokenFor(sub: string, sid: string, epoch = epochOf(sub)) {
  return jwt.sign(
    { sub, sid, epoch, jti: randomUUID(), purpose: 'refreshToken' },
    { secret: process.env.JWT_REFRESH_SECRET, expiresIn: '7d' },
  );
}

// The snapshots were recorded with the TypeORM services (same scenarios, same
// normalization); since step 4d the services run on Prisma.
function buildServices(client: PrismaService): Services {
  return {
    users: new UserService(client, redis as unknown as Redis),
    auth: new AuthService(client, jwt, redis as unknown as Redis),
  };
}

// ---------------------------------------------------------------- seed + normalization

const ids = {
  admin: randomUUID(),
  companyAdmin: randomUUID(),
  sales1: randomUUID(),
  sales2: randomUUID(),
  sales3: randomUUID(),
  disabled: randomUUID(),
  twofa: randomUUID(),
  lockme: randomUUID(),
  pwuser: randomUUID(),
  resetuser: randomUUID(),
  company1: randomUUID(),
  company2: randomUUID(),
};
const labelById = new Map<string, string>(
  Object.entries(ids).map(([k, v]) => [v, `<${k}>`]),
);

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 8, 30, 0));
const seededDates = new Set(
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => day(n).toISOString()),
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

const maskOtp = (text: string) => text.replace(/\b\d{6}\b/g, '<otp>');

function describeError(e: unknown) {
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

async function errorOf(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return 'no error';
  } catch (e) {
    return describeError(e);
  }
}

/** Several AuthService methods return exceptions instead of throwing them. */
async function settle(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    const value = await fn();
    if (value instanceof HttpException)
      return { returned: describeError(value) };
    return { value: norm(value) };
  } catch (e) {
    return { thrown: describeError(e) };
  }
}

/** Decoded JWT with iat/exp reduced to a lifetime and the random jti hidden. */
function token(raw: unknown) {
  const payload = jwt.decode<Record<string, unknown>>(String(raw));
  const { iat, exp, ...rest } = payload;
  if (rest.jti) rest.jti = '<jti>';
  if (rest.sid) rest.sid = '<sid>';
  return { ...(norm(rest) as Row), lifetime: Number(exp) - Number(iat) };
}

/** The redis key of the session (device) a refresh or access token belongs to. */
function sessionKeyOf(raw: string): string {
  const { sub, sid } = jwt.decode<{ sub: string; sid: string }>(raw);
  return sessionKey(sub, sid);
}

/** The redis keys of a user's sessions (one per device). */
function sessionKeysOf(
  redis: { store: Map<string, unknown> },
  userId: string,
): string[] {
  const prefix = `auth:refreshToken:user:${userId}:session:`;
  return [...redis.store.keys()].filter((k) => k.startsWith(prefix));
}

function page(over: Partial<PaginationDto> = {}): PaginationDto {
  return Object.assign(new PaginationDto(), over);
}

const PASSWORDS = {
  current: 'Current#1',
  old: 'Old#1',
};
let currentHash = '';
let oldHash = '';

interface SeedUser {
  id: string;
  first: string;
  email: string;
  phone: string;
  companyId: string | null;
  n: number;
  role?: string;
  realm?: string;
  enabled?: boolean;
  enable2FA?: boolean;
  createdById?: string | null;
}

async function seedUser(prisma: PrismaService, u: SeedUser) {
  const role = u.role ?? 'SALES';
  const realm = u.realm ?? 'TRANSPORT_COMPANY';
  const history = [currentHash, oldHash];
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                       "fanNumber", realm, role, enabled, "enable2FA", gender, "profilePictureUrl",
                       "companyId", "createdById", "createdAt", "updatedAt")
    VALUES (${u.id}::uuid, ${u.first}, 'Tester', ${u.email}, ${u.phone}, ${currentHash}, ${history}::text[],
            'FAN', ${realm}::users_realm_enum, ${role}::users_role_enum, ${u.enabled ?? true},
            ${u.enable2FA ?? false}, 'MALE', 'https://img/p.png', ${u.companyId}::uuid,
            ${u.createdById ?? null}::uuid, ${day(u.n)}, ${day(u.n)})`;
}

async function seed(prisma: PrismaService): Promise<void> {
  currentHash = await bcrypt.hash(PASSWORDS.current, 4);
  oldHash = await bcrypt.hash(PASSWORDS.old, 4);
  for (const [id, name, lic, n] of [
    [ids.company1, 'Selam Bus', 'LIC-1', 1],
    [ids.company2, 'Sky Bus', 'LIC-2', 2],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "tradeName", "phoneNumber", region,
                                       city, status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${lic}, ${name}, ${name}, '0911111111', 'Addis Ababa', 'Bole',
              'ACTIVE'::transport_companies_status_enum, 7.5, ${day(n)}, ${day(n)})`;
  }
  const users: SeedUser[] = [
    {
      id: ids.admin,
      first: 'Ada',
      email: 'ada@example.com',
      phone: '0911000000',
      companyId: null,
      n: 1,
      role: 'SUPER_ADMIN',
      realm: 'SYSTEM',
    },
    {
      id: ids.companyAdmin,
      first: 'Cora',
      email: 'cora@selam.test',
      phone: '0911000001',
      companyId: ids.company1,
      n: 2,
      role: 'COMPANY_ADMIN',
      createdById: ids.admin,
    },
    {
      id: ids.sales1,
      first: 'Abel',
      email: 'abel@selam.test',
      phone: '0911000002',
      companyId: ids.company1,
      n: 3,
      createdById: ids.companyAdmin,
    },
    {
      id: ids.sales2,
      first: 'Bethel',
      email: 'bethel@selam.test',
      phone: '0911000003',
      companyId: ids.company1,
      n: 4,
    },
    {
      id: ids.sales3,
      first: 'Abenezer',
      email: 'abenezer@sky.test',
      phone: '0911000004',
      companyId: ids.company2,
      n: 5,
    },
    {
      id: ids.disabled,
      first: 'Dina',
      email: 'dina@selam.test',
      phone: '0911000005',
      companyId: ids.company1,
      n: 6,
      enabled: false,
    },
    {
      id: ids.twofa,
      first: 'Tewodros',
      email: 'tewodros@selam.test',
      phone: '0911000006',
      companyId: ids.company1,
      n: 7,
      enable2FA: true,
    },
    {
      id: ids.lockme,
      first: 'Lulit',
      email: 'lulit@selam.test',
      phone: '0911000007',
      companyId: ids.company1,
      n: 8,
    },
    {
      id: ids.pwuser,
      first: 'Paulos',
      email: 'paulos@selam.test',
      phone: '0911000008',
      companyId: ids.company1,
      n: 9,
    },
    {
      id: ids.resetuser,
      first: 'Rahel',
      email: 'rahel@selam.test',
      phone: '0911000009',
      companyId: ids.company1,
      n: 10,
    },
  ];
  for (const u of users) await seedUser(prisma, u);
}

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

beforeEach(() => {
  mockedSendSMS.mockClear();
  mockedAxiosPost.mockClear();
});

const userRow = (id: string) =>
  prisma.user.findUniqueOrThrow({
    where: { id },
    select: {
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      password: true,
      passwordHistory: true,
      passwordSet: true,
      fanNumber: true,
      enabled: true,
      lockedReason: true,
      role: true,
      realm: true,
      gender: true,
      companyId: true,
      createdById: true,
      updatedAt: true,
    },
  });

/** userRow without the hashes, which are random. */
async function visibleRow(id: string): Promise<Row> {
  const { password, passwordHistory, ...rest } = await userRow(id);
  return {
    ...(norm(rest) as Row),
    fanNumber: rest.fanNumber,
    hasPassword: password !== null,
    passwordHistoryLength: passwordHistory.length,
  };
}

// ---------------------------------------------------------------- user service: reads

describe('UserService reads', () => {
  it('findAll: company users, default sort (createdAt DESC)', async () => {
    expect(
      norm(await s.users.findAll({ options: page(), companyId: ids.company1 })),
    ).toMatchSnapshot();
  });

  it('findAll: all companies, firstName ASC, page 2', async () => {
    const result = normPage(
      await s.users.findAll({
        options: page({
          page: 2,
          limit: 3,
          sortBy: 'firstName',
          sortOrder: 'ASC',
        }),
      }),
    );
    expect({
      ids: result.data.map((u) => u.id),
      meta: result.meta,
    }).toMatchSnapshot();
  });

  it('findAll: search with and without a company filter', async () => {
    for (const [search, companyId] of [
      ['abe', ids.company1],
      ['abe', undefined],
      ['TESTER', ids.company2],
      ['nobody', undefined],
    ] as const) {
      const result = normPage(
        await s.users.findAll({ options: page({ search }), companyId }),
      );
      expect({
        search,
        companyId: companyId && labelById.get(companyId),
        ids: result.data.map((u) => u.id),
        total: result.meta.totalItems,
      }).toMatchSnapshot();
    }
  });

  it('countUsers: one company and all', async () => {
    expect({
      company1: await s.users.countUsers(ids.company1),
      company2: await s.users.countUsers(ids.company2),
      all: await s.users.countUsers(undefined),
    }).toMatchSnapshot();
  });

  it('getUserDetail: company user, user without company, not found', async () => {
    expect(
      norm(await s.users.getUserDetail(superAdmin, ids.companyAdmin)),
    ).toMatchSnapshot();
    expect(
      norm(await s.users.getUserDetail(superAdmin, ids.admin)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.users.getUserDetail(superAdmin, randomUUID())),
    ).toMatchSnapshot();
  });

  it('getUserByPhone: same company, other company', async () => {
    expect(
      norm(await s.users.getUserByPhone('0911000002', ids.company1)),
    ).toMatchSnapshot();
    expect(
      await errorOf(() => s.users.getUserByPhone('0911000004', ids.company1)),
    ).toMatchSnapshot();
  });

  it('findOneByPhone: found, not found', async () => {
    expect(norm(await s.users.findOneByPhone('0911000003'))).toMatchSnapshot();
    expect(
      await errorOf(() => s.users.findOneByPhone('0999999999')),
    ).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- user service: writes

const newUser = (over: Partial<CreateUserDTO> = {}): CreateUserDTO =>
  Object.assign(new CreateUserDTO(), {
    firstName: 'Nardos',
    lastName: 'New',
    email: 'nardos@sky.test',
    phone: '0922000001',
    gender: Gender.FEMALE,
    role: ROLE.SALES,
    realm: REALM.TRANSPORT_COMPANY,
    ...over,
  });

/** The signed-in users of the seed, as the JWT strategy puts them on the request. */
const superAdmin = {
  userId: ids.admin,
  role: 'SUPER_ADMIN',
  realm: 'SYSTEM',
  companyId: null,
};
const companyAdmin = {
  userId: ids.companyAdmin,
  role: 'COMPANY_ADMIN',
  realm: 'TRANSPORT_COMPANY',
  companyId: ids.company1,
};

const updateDto = (over: Partial<UpdateUserDTO>): UpdateUserDTO =>
  Object.assign(new UpdateUserDTO(), over);

describe('UserService writes', () => {
  it('createUser: creates the user, texts a one-time password', async () => {
    const created = await s.users.createUser({
      actor: companyAdmin,
      data: newUser(),
    });
    expect(norm(created)).toMatchSnapshot();
    const id = (created as unknown as { id: string }).id;
    expect(await visibleRow(id)).toMatchSnapshot();

    expect(mockedSendSMS).toHaveBeenCalledTimes(1);
    const [to, message] = mockedSendSMS.mock.calls[0] as [string, string];
    expect({ to, message: maskOtp(message) }).toMatchSnapshot();
    const otp = /\b(\d{6})\b/.exec(message)![1];
    const row = await userRow(id);
    expect(await bcrypt.compare(otp, row.password!)).toBe(true);
    expect(await bcrypt.compare(otp, row.passwordHistory[0])).toBe(true);
  });

  it('createUser: duplicate phone', async () => {
    expect(
      await errorOf(() =>
        s.users.createUser({
          actor: companyAdmin,
          data: newUser({ phone: '0911000002' }),
        }),
      ),
    ).toMatchSnapshot();
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('createUser: without a role fails and sends nothing', async () => {
    await expect(
      s.users.createUser({
        actor: superAdmin,
        data: newUser({
          companyId: ids.company1,
          phone: '0922000009',
          role: undefined as unknown as ROLE,
        }),
      }),
    ).rejects.toBeDefined();
    expect(mockedSendSMS).not.toHaveBeenCalled();
    expect(await prisma.user.count({ where: { phone: '0922000009' } })).toBe(0);
  });

  it('updateateUser: updates the user named in the URL', async () => {
    const result = await s.users.updateateUser({
      actor: superAdmin,
      id: ids.sales2,
      data: updateDto({
        id: ids.sales2,
        firstName: 'Bethelhem',
        lastName: 'Updated',
        phone: '0911000003',
        email: 'bethelhem@selam.test',
      }),
    });
    expect(norm(result)).toMatchSnapshot();
    expect(await visibleRow(ids.sales2)).toMatchSnapshot();
  });

  it('updateateUser: the URL names the user; a different body id is a 400 (F11, was: the body id was updated)', async () => {
    expect(
      await errorOf(() =>
        s.users.updateateUser({
          actor: superAdmin,
          id: ids.sales1,
          data: updateDto({
            id: ids.sales3,
            firstName: 'Abenezer',
            lastName: 'Moved',
            phone: '0911000004',
          }),
        }),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'The user id in the request body does not match the URL.',
    });
    expect(
      await errorOf(() =>
        s.users.updateateUser({
          actor: superAdmin,
          id: randomUUID(),
          data: updateDto({
            firstName: 'X',
            lastName: 'Y',
            phone: '0911000003',
          }),
        }),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'User not found.',
    });
    expect((await visibleRow(ids.sales1)).lastName).toBe('Tester');
    expect((await visibleRow(ids.sales3)).lastName).toBe('Tester');
  });

  it('updateateUser: password, fanNumber and realm are not edited (F11, was: password stored as given)', async () => {
    const before = await userRow(ids.sales3);
    await s.users.updateateUser({
      actor: superAdmin,
      id: ids.sales3,
      data: updateDto({
        firstName: 'Abenezer',
        lastName: 'Moved',
        phone: '0911000004',
        ...({
          password: 'plain-text',
          fanNumber: 'FAN-2',
          realm: 'SYSTEM',
        } as Partial<UpdateUserDTO>),
      }),
    });
    const row = await userRow(ids.sales3);
    expect({
      password: row.password,
      fanNumber: row.fanNumber,
      realm: row.realm,
      lastName: row.lastName,
    }).toEqual({
      password: before.password,
      fanNumber: before.fanNumber,
      realm: before.realm,
      lastName: 'Moved',
    });
  });

  it('updateateUser: a phone already in use fails', async () => {
    await expect(
      s.users.updateateUser({
        actor: superAdmin,
        id: ids.sales3,
        data: updateDto({
          id: ids.sales3,
          firstName: 'Abenezer',
          lastName: 'Moved',
          phone: '0911000002',
        }),
      }),
    ).rejects.toBeDefined();
    expect((await visibleRow(ids.sales3)).phone).toBe('0911000004');
  });

  it('updateUserStatus: toggles enabled; not found', async () => {
    const first = await s.users.updateUserStatus(superAdmin, ids.sales2);
    const afterFirst = (await visibleRow(ids.sales2)).enabled;
    const second = await s.users.updateUserStatus(superAdmin, ids.sales2);
    const afterSecond = (await visibleRow(ids.sales2)).enabled;
    expect({
      first: norm(first),
      afterFirst,
      second: norm(second),
      afterSecond,
    }).toMatchSnapshot();
    expect(
      await errorOf(() => s.users.updateUserStatus(superAdmin, randomUUID())),
    ).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- auth service

describe('AuthService profile and lookups', () => {
  it('getMe: company user, user without company, not found', async () => {
    expect(norm(await s.auth.getMe(ids.companyAdmin))).toMatchSnapshot();
    expect(norm(await s.auth.getMe(ids.admin))).toMatchSnapshot();
    expect(await errorOf(() => s.auth.getMe(randomUUID()))).toMatchSnapshot();
  });

  it('findOne: by email; not found', async () => {
    expect(norm(await s.auth.findOne('cora@selam.test'))).toMatchSnapshot();
    expect(
      await errorOf(() => s.auth.findOne('nobody@example.com')),
    ).toMatchSnapshot();
  });
});

describe('AuthService login', () => {
  it('unknown phone and disabled account (F20: same reply as a wrong password)', async () => {
    const invalid = {
      thrown: {
        error: 'UnauthorizedException',
        status: 401,
        message: 'Invalid phone number or password',
      },
    };
    expect(
      await settle(() => s.auth.login({ phone: '0999999999', password: 'x' })),
    ).toEqual(invalid);
    // disabled account, wrong password: nothing tells it is disabled
    expect(
      await settle(() => s.auth.login({ phone: '0911000005', password: 'x' })),
    ).toEqual(invalid);
    // disabled account, right password: told it is blocked
    expect(
      await settle(() =>
        s.auth.login({ phone: '0911000005', password: PASSWORDS.current }),
      ),
    ).toMatchSnapshot();
  });

  it('success without 2FA: tokens, refresh token kept in redis', async () => {
    const result = (await s.auth.login({
      phone: '0911000001',
      password: PASSWORDS.current,
    })) as { accessToken: string; refreshToken: string; success: boolean };
    expect({
      success: result.success,
      accessToken: token(result.accessToken),
      refreshToken: token(result.refreshToken),
    }).toMatchSnapshot();
    expect(redis.store.get(sessionKeyOf(result.refreshToken))).toBe(
      result.refreshToken,
    );
    // both tokens name the same session
    expect(sessionKeyOf(result.accessToken)).toBe(
      sessionKeyOf(result.refreshToken),
    );
    expect(redis.store.has('auth:login-failures:phone:0911000001')).toBe(false);
  });

  it('success with 2FA: only an OTP token, no session (F17)', async () => {
    for (const k of sessionKeysOf(redis, ids.twofa)) redis.store.delete(k);
    mockedSendSMS.mockClear();
    const result = (await s.auth.login({
      phone: '0911000006',
      password: PASSWORDS.current,
    })) as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(['otpToken', 'success']);
    expect(token(result.otpToken)).toEqual({
      sub: '<twofa>',
      purpose: 'otp',
      lifetime: 300,
    });
    expect(mockedSendSMS).toHaveBeenCalledTimes(1);
    const [to, message] = mockedSendSMS.mock.calls[0] as [string, string];
    expect({ to, message: maskOtp(message) }).toEqual({
      to: '0911000006',
      message: 'Your one time password is <otp>. Use this to login',
    });
    // the code is in the message and in redis; no refresh token yet
    expect(message).toContain(redis.store.get(`auth:otp:user:${ids.twofa}`));
    expect(sessionKeysOf(redis, ids.twofa)).toEqual([]);
  });

  it('2FA: the SMS fails, the login fails and no code is kept (F17)', async () => {
    mockedSendSMS.mockResolvedValueOnce(false);
    expect(
      await errorOf(() =>
        s.auth.login({ phone: '0911000006', password: PASSWORDS.current }),
      ),
    ).toEqual({
      error: 'ServiceUnavailableException',
      status: 503,
      message: 'The login code could not be sent. Please try again.',
    });
    expect(redis.store.has(`auth:otp:user:${ids.twofa}`)).toBe(false);
  });

  it('verifyOTP: wrong code, right code starts the session, single use (F17)', async () => {
    await s.auth.login({ phone: '0911000006', password: PASSWORDS.current });
    const otp = redis.store.get(`auth:otp:user:${ids.twofa}`)!;
    const wrong = otp === '000000' ? '000001' : '000000';
    const invalid = {
      error: 'UnauthorizedException',
      status: 401,
      message: 'The code is invalid or has expired.',
    };
    expect(await errorOf(() => s.auth.verifyOTP(ids.twofa, wrong))).toEqual(
      invalid,
    );

    const tokens = await s.auth.verifyOTP(ids.twofa, otp);
    expect(Object.keys(tokens).sort()).toEqual(['accessToken', 'refreshToken']);
    expect(token(tokens.accessToken)).toMatchObject({
      sub: '<twofa>',
      purpose: 'accessToken',
      role: 'SALES',
      lifetime: 600,
    });
    expect(token(tokens.refreshToken)).toMatchObject({
      sub: '<twofa>',
      purpose: 'refreshToken',
      lifetime: 604800,
    });
    expect(redis.store.get(sessionKeyOf(tokens.refreshToken))).toBe(
      tokens.refreshToken,
    );
    for (const key of [
      `auth:otp:user:${ids.twofa}`,
      `auth:otp-attempts:user:${ids.twofa}`,
      `auth:login-attempt-count:user:${ids.twofa}`,
    ]) {
      expect(redis.store.has(key)).toBe(false);
    }
    // the same code a second time
    expect(await errorOf(() => s.auth.verifyOTP(ids.twofa, otp))).toEqual(
      invalid,
    );
  });

  it('verifyOTP: 5 wrong codes cancel the login (F17)', async () => {
    await s.auth.login({ phone: '0911000006', password: PASSWORDS.current });
    const otp = redis.store.get(`auth:otp:user:${ids.twofa}`)!;
    const wrong = otp === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) {
      expect(await errorOf(() => s.auth.verifyOTP(ids.twofa, wrong))).toEqual(
        expect.objectContaining({ status: 401 }),
      );
    }
    expect(redis.store.has(`auth:otp:user:${ids.twofa}`)).toBe(false);
    expect(redis.store.has(`auth:otp-attempts:user:${ids.twofa}`)).toBe(false);
    // the right code no longer works
    expect(await errorOf(() => s.auth.verifyOTP(ids.twofa, otp))).toEqual(
      expect.objectContaining({ status: 401 }),
    );
    // a new login sends a new code with a fresh count
    await s.auth.login({ phone: '0911000006', password: PASSWORDS.current });
    const next = redis.store.get(`auth:otp:user:${ids.twofa}`)!;
    await expect(s.auth.verifyOTP(ids.twofa, next)).resolves.toHaveProperty(
      'accessToken',
    );
  });

  it('verifyOTP: a code with a leading zero; an account disabled meanwhile (F17)', async () => {
    redis.store.set(`auth:otp:user:${ids.twofa}`, '012345');
    await expect(s.auth.verifyOTP(ids.twofa, '012345')).resolves.toHaveProperty(
      'accessToken',
    );

    await s.auth.login({ phone: '0911000006', password: PASSWORDS.current });
    const otp = redis.store.get(`auth:otp:user:${ids.twofa}`)!;
    await prisma.user.update({
      where: { id: ids.twofa },
      data: { enabled: false },
    });
    try {
      expect(await errorOf(() => s.auth.verifyOTP(ids.twofa, otp))).toEqual(
        expect.objectContaining({ status: 401 }),
      );
    } finally {
      await prisma.user.update({
        where: { id: ids.twofa },
        data: { enabled: true },
      });
    }
  });

  it('wrong passwords: 5 lock the number for a while, never the account (F20)', async () => {
    const lockKey = 'auth:login-lock:phone:0911000007';
    const failuresKey = 'auth:login-failures:phone:0911000007';
    const attempt = (password = 'wrong') =>
      settle(() => s.auth.login({ phone: '0911000007', password }));
    const invalid = {
      thrown: {
        error: 'UnauthorizedException',
        status: 401,
        message: 'Invalid phone number or password',
      },
    };
    const locked = {
      thrown: {
        error: 'HttpException',
        status: 429,
        message: 'Too many failed login attempts. Please try again later.',
      },
    };

    // a success clears the count
    for (let i = 0; i < 4; i++) expect(await attempt()).toEqual(invalid);
    expect(redis.store.get(failuresKey)).toBe('4');
    expect(await attempt(PASSWORDS.current)).toMatchObject({
      value: { success: true },
    });
    expect(redis.store.has(failuresKey)).toBe(false);

    // 5 in a row lock the number; the right password is refused too
    for (let i = 0; i < 4; i++) expect(await attempt()).toEqual(invalid);
    expect(await attempt()).toEqual(locked);
    expect(redis.store.has(lockKey)).toBe(true);
    expect(await attempt()).toEqual(locked);
    expect(await attempt(PASSWORDS.current)).toEqual(locked);

    // the account itself is untouched
    const row = await prisma.user.findUniqueOrThrow({
      where: { id: ids.lockme },
      select: { enabled: true, lockedReason: true },
    });
    expect(row).toEqual({ enabled: true, lockedReason: null });

    // the lock ends by itself (the fake redis has no expiry)
    redis.store.delete(lockKey);
    expect(await attempt(PASSWORDS.current)).toMatchObject({
      value: { success: true },
    });
  });

  it('an unknown number is locked the same way (F20)', async () => {
    const attempt = () =>
      settle(() => s.auth.login({ phone: ' 0988000000 ', password: 'x' }));
    const statuses: unknown[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push(
        ((await attempt()) as { thrown: { status: number } }).thrown.status,
      );
    }
    expect(statuses).toEqual([401, 401, 401, 401, 429, 429]);
    expect(redis.store.has('auth:login-lock:phone:0988000000')).toBe(true);
    redis.store.delete('auth:login-lock:phone:0988000000');
  });
});

describe('AuthService tokens and passwords', () => {
  it('refreshToken: unknown user; new tokens', async () => {
    expect(
      await settle(() => s.auth.refreshToken(randomUUID(), 'any')),
    ).toMatchSnapshot();
    const current = refreshTokenFor(ids.admin, 'admin-device');
    redis.store.set(sessionKey(ids.admin, 'admin-device'), current);
    const result = (await s.auth.refreshToken(ids.admin, current)) as {
      accessToken: string;
      refreshToken: string;
    };
    expect({
      accessToken: token(result.accessToken),
      refreshToken: token(result.refreshToken),
    }).toMatchSnapshot();
    // rotated within the same session
    expect(redis.store.get(sessionKey(ids.admin, 'admin-device'))).toBe(
      result.refreshToken,
    );
    expect(jwt.decode<{ sid: string }>(result.accessToken).sid).toBe(
      'admin-device',
    );
  });

  it('changePassword: unknown, reused, wrong current, success', async () => {
    expect({
      unknown: await settle(() =>
        s.auth.changePassword(randomUUID(), PASSWORDS.current, 'New#1'),
      ),
      reused: await settle(() =>
        s.auth.changePassword(ids.pwuser, PASSWORDS.current, PASSWORDS.old),
      ),
      wrongCurrent: await settle(() =>
        s.auth.changePassword(ids.pwuser, 'nope', 'New#1'),
      ),
      // the new session's tokens are checked in the F18 tests
      success: await settle(async () => {
        const r = await s.auth.changePassword(
          ids.pwuser,
          ` ${PASSWORDS.current} `,
          'New#1',
        );
        return r instanceof HttpException ? r : { message: r.message };
      }),
    }).toMatchSnapshot();
    const row = await userRow(ids.pwuser);
    expect(await bcrypt.compare('New#1', row.password!)).toBe(true);
    expect(await bcrypt.compare('New#1', row.passwordHistory[0])).toBe(true);
    expect(await visibleRow(ids.pwuser)).toMatchSnapshot();
  });

  it('reset password: request and verify (F12: same reply for every number, codes thrown not returned)', async () => {
    const reply = {
      message:
        'If this phone number is registered, a one-time password has been sent to it.',
    };
    expect(await s.auth.resetPasswordRequest('0999999999')).toEqual(reply);
    expect(await s.auth.resetPasswordRequest('0911000009')).toEqual(reply);
    expect(mockedSendSMS).toHaveBeenCalledTimes(1);
    const [to, message] = mockedSendSMS.mock.calls[0] as [string, string];
    expect({ to, message: maskOtp(message) }).toEqual({
      to: '0911000009',
      message:
        'Your one time password is <otp>. Use this to reset your password',
    });
    const otp = redis.store.get(
      `auth:reset-password-otp:user:${ids.resetuser}`,
    )!;
    expect(message).toContain(otp);

    const invalid = {
      error: 'UnauthorizedException',
      status: 401,
      message: 'The code is invalid or has expired.',
    };
    expect({
      unknown: await errorOf(() =>
        s.auth.VerifyResetPasswordRequest('New#2', '0999999999', otp),
      ),
      noOtp: await errorOf(() =>
        s.auth.VerifyResetPasswordRequest('New#2', '0911000008', otp),
      ),
      wrongOtp: await errorOf(() =>
        s.auth.VerifyResetPasswordRequest(
          'New#2',
          '0911000009',
          otp === '000000' ? '111111' : '000000',
        ),
      ),
    }).toEqual({ unknown: invalid, noOtp: invalid, wrongOtp: invalid });
    expect(
      await errorOf(() =>
        s.auth.VerifyResetPasswordRequest(PASSWORDS.old, '0911000009', otp),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'You cannot reuse an old password',
    });
    const device = refreshTokenFor(ids.resetuser, 'reset-device');
    redis.store.set(sessionKey(ids.resetuser, 'reset-device'), device);
    redis.store.set(`auth:refreshToken:user:${ids.resetuser}`, 'legacy');
    expect(
      await s.auth.VerifyResetPasswordRequest('New#2', '0911000009', otp),
    ).toEqual({ message: 'your password is successfully changed' });
    const row = await userRow(ids.resetuser);
    expect(await bcrypt.compare('New#2', row.password!)).toBe(true);
    expect(await visibleRow(ids.resetuser)).toMatchSnapshot();
    // The code worked once, and the user's other sessions ended.
    expect(
      await errorOf(() =>
        s.auth.VerifyResetPasswordRequest('New#3', '0911000009', otp),
      ),
    ).toEqual(invalid);
    expect(redis.store.has(`auth:refreshToken:user:${ids.resetuser}`)).toBe(
      false,
    );
    // the device's refresh token is refused: its epoch has passed
    expect(
      await errorOf(() => s.auth.refreshToken(ids.resetuser, device)),
    ).toMatchObject({ error: 'UnauthorizedException', status: 401 });
  });

  it('logout removes the refresh token', async () => {
    redis.store.set(sessionKey(ids.admin, 'phone'), 'x');
    redis.store.set(sessionKey(ids.admin, 'laptop'), 'y');
    expect(await s.auth.logout(ids.admin, 'phone')).toMatchSnapshot();
    expect(redis.store.has(sessionKey(ids.admin, 'phone'))).toBe(false);
    // the user's other device stays signed in
    expect(redis.store.get(sessionKey(ids.admin, 'laptop'))).toBe('y');
    redis.store.delete(sessionKey(ids.admin, 'laptop'));

    // a token from before sessions were per device ends the legacy session
    redis.store.set(`auth:refreshToken:user:${ids.admin}`, 'x');
    await s.auth.logout(ids.admin);
    expect(redis.store.has(`auth:refreshToken:user:${ids.admin}`)).toBe(false);
  });
});

// ---------------------------------------------------------------- intended changes

describe('Changes made during the Prisma port (step 4d)', () => {
  it('a company-filtered search no longer reaches other companies (snapshot updated)', async () => {
    const result = normPage(
      await s.users.findAll({
        options: page({ search: 'abe' }),
        companyId: ids.company1,
      }),
    );
    expect(result.data.map((u) => u.id)).toEqual(['<sales1>']);
  });

  it('findAll: an unknown or secret sortBy is a 400', async () => {
    for (const sortBy of ['nope', 'password', 'passwordHistory']) {
      expect(
        await errorOf(() =>
          s.users.findAll({
            options: page({ sortBy }),
            companyId: ids.company1,
          }),
        ),
      ).toMatchObject({ error: 'BadRequestException', status: 400 });
    }
  });

  it('responses carry no user secrets', async () => {
    const secrets = (value: unknown) =>
      [...SECRET_KEYS].filter((k) => JSON.stringify(value).includes(`"${k}"`));
    const list = await s.users.findAll({ options: page() });
    expect(secrets(list)).toEqual([]);
    expect(secrets(await s.users.findOneByPhone('0911000003'))).toEqual([]);
    expect(secrets(await s.auth.findOne('cora@selam.test'))).toEqual([]);
    const created = await s.users.createUser({
      actor: companyAdmin,
      data: newUser({ phone: '0922000020', email: 'x@selam.test' }),
    });
    expect(secrets(created)).toEqual([]);
  });

  it('access tokens no longer carry the fanNumber', async () => {
    const login = (await s.auth.login({
      phone: '0911000000',
      password: PASSWORDS.current,
    })) as { accessToken: string; refreshToken: string };
    const refreshed = (await s.auth.refreshToken(
      ids.admin,
      login.refreshToken,
    )) as {
      accessToken: string;
    };
    for (const raw of [login.accessToken, refreshed.accessToken]) {
      const payload = jwt.decode<Record<string, unknown>>(raw);
      expect(payload).not.toHaveProperty('fanNumber');
      expect(payload).not.toHaveProperty('password');
      expect(payload).not.toHaveProperty('passwordHistory');
      expect(payload).toMatchObject({ sub: ids.admin, role: 'SUPER_ADMIN' });
    }
  });

  it('createUser: company admins need a company, super admins must have none', async () => {
    const attempt = (
      actor: typeof superAdmin | typeof companyAdmin,
      role: ROLE,
      companyId: string | undefined,
      phone: string,
    ) =>
      errorOf(() =>
        s.users.createUser({
          actor,
          data: newUser({
            role,
            realm:
              role === ROLE.SUPER_ADMIN
                ? REALM.SYSTEM
                : REALM.TRANSPORT_COMPANY,
            companyId: companyId as string,
            phone,
            email: `${phone}@x.test`,
          }),
        }),
      );
    // 2026-12-26: a super admin's users never have a company.
    expect(
      await attempt(superAdmin, ROLE.COMPANY_ADMIN, ids.company2, '0922000030'),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        "A super admin creates super admins only; company staff are added by their company's admin.",
    });
    expect(
      await attempt(superAdmin, ROLE.SUPER_ADMIN, ids.company1, '0922000031'),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'A super admin must not belong to a company.',
    });
    expect(mockedSendSMS).not.toHaveBeenCalled();
    expect(
      await prisma.user.count({
        where: { phone: { in: ['0922000030', '0922000031'] } },
      }),
    ).toBe(0);

    expect(
      await attempt(companyAdmin, ROLE.COMPANY_ADMIN, undefined, '0922000032'),
    ).toBe('no error');
    expect(
      await attempt(superAdmin, ROLE.SUPER_ADMIN, undefined, '0922000033'),
    ).toBe('no error');
    const rows = await prisma.user.findMany({
      where: { phone: { in: ['0922000032', '0922000033'] } },
      select: { role: true, companyId: true },
      orderBy: { phone: 'asc' },
    });
    expect(norm(rows)).toEqual([
      { role: 'COMPANY_ADMIN', companyId: '<company1>' },
      { role: 'SUPER_ADMIN' },
    ]);
  });

  it('updateateUser: a role change must keep the admin/company rule', async () => {
    const update = (id: string, role: ROLE, phone: string) =>
      errorOf(() =>
        s.users.updateateUser({
          actor: superAdmin,
          id,
          data: updateDto({
            id,
            firstName: 'Changed',
            lastName: 'Role',
            phone,
            role,
          }),
        }),
      );
    // Since F11 a role only changes within its realm, which also keeps the rule.
    expect(await update(ids.sales1, ROLE.SUPER_ADMIN, '0911000002')).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        'The role SALES cannot be changed to SUPER_ADMIN; a role can only change within its realm.',
    });
    expect(await update(ids.admin, ROLE.COMPANY_ADMIN, '0911000000')).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        'The role SUPER_ADMIN cannot be changed to COMPANY_ADMIN; a role can only change within its realm.',
    });
    expect((await visibleRow(ids.sales1)).role).toBe('SALES');
    expect((await visibleRow(ids.admin)).role).toBe('SUPER_ADMIN');

    expect(await update(ids.sales1, ROLE.COMPANY_ADMIN, '0911000002')).toBe(
      'no error',
    );
    expect((await visibleRow(ids.sales1)).role).toBe('COMPANY_ADMIN');
  });
});

// ---------------------------------------------------------------- F10

describe('F10: who may create which user', () => {
  let phoneSeq = 40;
  const attempt = (
    actor: typeof superAdmin | typeof companyAdmin | Record<string, unknown>,
    over: Partial<CreateUserDTO>,
  ) => {
    const phone = `09220000${phoneSeq++}`;
    return errorOf(() =>
      s.users.createUser({
        actor: actor as typeof superAdmin,
        data: newUser({ phone, email: `${phone}@x.test`, ...over }),
      }),
    ).then(async (result) => ({
      result,
      row: await prisma.user.findUnique({
        where: { phone },
        select: { role: true, realm: true, companyId: true, createdById: true },
      }),
    }));
  };
  const refused = (status: number, message: string) => ({
    result: {
      error: status === 403 ? 'ForbiddenException' : 'BadRequestException',
      status,
      message,
    },
    row: null,
  });

  it('a company admin cannot create a super admin, or anyone in the SYSTEM realm (the audit attack)', async () => {
    expect(
      await attempt(companyAdmin, {
        role: ROLE.SUPER_ADMIN,
        realm: REALM.SYSTEM,
      }),
    ).toEqual(refused(403, 'Only a super admin can create a super admin.'));
    expect(
      await attempt(companyAdmin, {
        role: ROLE.COMPANY_ADMIN,
        realm: REALM.SYSTEM,
      }),
    ).toEqual(
      refused(
        400,
        'A user with role COMPANY_ADMIN must be in the TRANSPORT_COMPANY realm.',
      ),
    );
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('a company admin creates staff and other company admins in their own company only', async () => {
    for (const role of [ROLE.SALES, ROLE.CONDUCTOR, ROLE.COMPANY_ADMIN]) {
      expect(await attempt(companyAdmin, { role })).toEqual({
        result: 'no error',
        row: {
          role,
          realm: 'TRANSPORT_COMPANY',
          companyId: ids.company1,
          createdById: ids.companyAdmin,
        },
      });
    }
    expect(await attempt(companyAdmin, { companyId: ids.company2 })).toEqual(
      refused(403, 'A company admin can only add users to their own company.'),
    );
    // Naming their own company is fine.
    expect(
      (await attempt(companyAdmin, { companyId: ids.company1 })).result,
    ).toBe('no error');
    // Only the four roles of the users page (2026-12-26).
    for (const role of [ROLE.MAKER, ROLE.CHECKER, ROLE.DISPACHER]) {
      expect(await attempt(companyAdmin, { role })).toEqual(
        refused(400, `Users with role ${role} cannot be created here.`),
      );
    }
  });

  it('a super admin creates super admins only, never with a company (2026-12-26)', async () => {
    expect(
      await attempt(superAdmin, {
        role: ROLE.SUPER_ADMIN,
        realm: REALM.SYSTEM,
      }),
    ).toEqual({
      result: 'no error',
      row: {
        role: 'SUPER_ADMIN',
        realm: 'SYSTEM',
        companyId: null,
        createdById: ids.admin,
      },
    });
    const staffOnly = refused(
      400,
      "A super admin creates super admins only; company staff are added by their company's admin.",
    );
    expect(
      await attempt(superAdmin, {
        role: ROLE.COMPANY_ADMIN,
        companyId: ids.company2,
      }),
    ).toEqual(staffOnly);
    expect(await attempt(superAdmin, { role: ROLE.SALES })).toEqual(staffOnly);
  });

  it('role and realm must be given and match; passengers are not created here', async () => {
    expect(
      await attempt(superAdmin, {
        role: ROLE.SUPER_ADMIN,
        realm: REALM.TRANSPORT_COMPANY,
      }),
    ).toEqual(
      refused(400, 'A user with role SUPER_ADMIN must be in the SYSTEM realm.'),
    );
    expect(
      await attempt(superAdmin, {
        companyId: ids.company1,
        realm: undefined as unknown as REALM,
      }),
    ).toEqual(refused(400, 'Role and realm are required.'));
    expect(
      await attempt(superAdmin, {
        role: ROLE.PASSANGER,
        realm: REALM.PASSANGER,
      }),
    ).toEqual(
      refused(400, 'Users with role PASSANGER cannot be created here.'),
    );
  });

  it('nobody else may create users, including a SYSTEM-realm company admin', async () => {
    for (const actor of [
      { ...companyAdmin, realm: 'SYSTEM' },
      { ...companyAdmin, companyId: null },
      { ...superAdmin, realm: 'TRANSPORT_COMPANY' },
      {
        userId: ids.sales1,
        role: 'SALES',
        realm: 'TRANSPORT_COMPANY',
        companyId: ids.company1,
      },
    ]) {
      expect(await attempt(actor, {})).toEqual(
        refused(403, 'You are not allowed to create users.'),
      );
    }
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- F11

describe('F11: who may edit which user, and what', () => {
  const edit = (
    actor: Record<string, unknown>,
    id: string,
    over: Partial<UpdateUserDTO> = {},
  ) =>
    errorOf(async () => {
      const row = await userRow(id);
      return s.users.updateateUser({
        actor: actor as typeof superAdmin,
        id,
        data: updateDto({
          firstName: row.firstName,
          lastName: 'Edited',
          phone: row.phone,
          ...over,
        }),
      });
    });
  const notFound = {
    error: 'BadRequestException',
    status: 400,
    message: 'User not found.',
  };
  const forbidden = {
    error: 'ForbiddenException',
    status: 403,
    message: 'You are not allowed to edit users.',
  };

  it('a company admin edits users of their own company, including their role within the company', async () => {
    expect(await edit(companyAdmin, ids.sales2, { role: ROLE.CONDUCTOR })).toBe(
      'no error',
    );
    expect(await userRow(ids.sales2)).toMatchObject({
      lastName: 'Edited',
      role: 'CONDUCTOR',
      companyId: ids.company1,
    });
  });

  it('a role edit does not make a driver or stop one being a driver (2026-12-26)', async () => {
    expect(await edit(companyAdmin, ids.sales2, { role: ROLE.DRIVER })).toEqual(
      {
        error: 'BadRequestException',
        status: 400,
        message:
          'A role edit cannot make a user a driver or stop them being one; create the driver as a new user instead.',
      },
    );
    expect(await edit(companyAdmin, ids.sales2, { role: ROLE.MAKER })).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'Users cannot be given the role MAKER here.',
    });
    expect((await userRow(ids.sales2)).role).toBe('CONDUCTOR');
  });

  it('a company admin cannot reach users of another company or a super admin: same answer as an unknown id', async () => {
    const before = [await userRow(ids.sales3), await userRow(ids.admin)];
    expect(await edit(companyAdmin, ids.sales3)).toEqual(notFound);
    expect(
      await edit(companyAdmin, ids.admin, { phone: '0911999999' }),
    ).toEqual(notFound);
    expect([await userRow(ids.sales3), await userRow(ids.admin)]).toEqual(
      before,
    );
  });

  it('a company admin cannot make anyone a super admin', async () => {
    expect(
      await edit(companyAdmin, ids.sales2, { role: ROLE.SUPER_ADMIN }),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        'The role CONDUCTOR cannot be changed to SUPER_ADMIN; a role can only change within its realm.',
    });
    expect((await userRow(ids.sales2)).role).toBe('CONDUCTOR');
  });

  it('a super admin edits users of any company and other super admins', async () => {
    expect(await edit(superAdmin, ids.sales3, { role: ROLE.CONDUCTOR })).toBe(
      'no error',
    );
    expect(await userRow(ids.sales3)).toMatchObject({
      role: 'CONDUCTOR',
      companyId: ids.company2,
    });
    expect(await edit(superAdmin, ids.admin)).toBe('no error');
    expect((await userRow(ids.admin)).role).toBe('SUPER_ADMIN');
  });

  it('nobody else may edit users, including a SYSTEM-realm company admin', async () => {
    const before = await userRow(ids.sales1);
    for (const actor of [
      { ...companyAdmin, realm: 'SYSTEM' },
      { ...companyAdmin, companyId: null },
      { ...superAdmin, realm: 'TRANSPORT_COMPANY' },
      {
        userId: ids.sales1,
        role: 'SALES',
        realm: 'TRANSPORT_COMPANY',
        companyId: ids.company1,
      },
    ]) {
      expect(await edit(actor, ids.sales1)).toEqual(forbidden);
    }
    expect(await userRow(ids.sales1)).toEqual(before);
  });
});

// ---------------------------------------------------------------- F12

describe('F12: password reset cannot be brute-forced or used to probe numbers', () => {
  const PHONE = '0911000009';
  const otpKey = `auth:reset-password-otp:user:${ids.resetuser}`;
  const tooMany = (message: string) => ({
    error: 'HttpException',
    status: 429,
    message,
  });
  const invalid = {
    error: 'UnauthorizedException',
    status: 401,
    message: 'The code is invalid or has expired.',
  };
  /** Forget every reset limit, as if time had passed (the fake has no expiry). */
  const clearResetKeys = () => {
    for (const key of [...redis.store.keys()]) {
      if (key.startsWith('auth:reset-password')) redis.store.delete(key);
    }
  };
  const newCode = async () => {
    clearResetKeys();
    await s.auth.resetPasswordRequest(PHONE);
    return redis.store.get(otpKey)!;
  };
  const wrong = (otp: string) => (otp === '000000' ? '111111' : '000000');

  beforeEach(clearResetKeys);

  it('one request a minute and five an hour per number, registered or not', async () => {
    for (const phone of [PHONE, '0999999998']) {
      expect(await errorOf(() => s.auth.resetPasswordRequest(phone))).toBe(
        'no error',
      );
      expect(await errorOf(() => s.auth.resetPasswordRequest(phone))).toEqual(
        tooMany('Please wait a minute before asking for another code.'),
      );
      for (let i = 2; i <= 5; i++) {
        redis.store.delete(`auth:reset-password:cooldown:phone:${phone}`);
        expect(await errorOf(() => s.auth.resetPasswordRequest(phone))).toBe(
          'no error',
        );
      }
      redis.store.delete(`auth:reset-password:cooldown:phone:${phone}`);
      expect(await errorOf(() => s.auth.resetPasswordRequest(phone))).toEqual(
        tooMany('Too many password reset requests. Please try again later.'),
      );
    }
    // Five codes were texted to the registered number, none to the other.
    expect(mockedSendSMS).toHaveBeenCalledTimes(5);
  });

  it('five tries per code: then the code is gone, even the right one fails', async () => {
    const otp = await newCode();
    for (let i = 0; i < 5; i++) {
      expect(
        await errorOf(() =>
          s.auth.VerifyResetPasswordRequest('Next#1', PHONE, wrong(otp)),
        ),
      ).toEqual(invalid);
    }
    expect(redis.store.has(otpKey)).toBe(false);
    expect(
      await errorOf(() =>
        s.auth.VerifyResetPasswordRequest('Next#1', PHONE, otp),
      ),
    ).toEqual(invalid);
  });

  it('parallel guesses are counted before they are compared: at most five are tried', async () => {
    const otp = await newCode();
    const before = (await userRow(ids.resetuser)).password;
    // 30 guesses at once, the right code last: it is never compared.
    const guesses = [...Array.from({ length: 29 }, () => wrong(otp)), otp];
    const results = await Promise.all(
      guesses.map((guess) =>
        errorOf(() =>
          s.auth.VerifyResetPasswordRequest('Next#2', PHONE, guess),
        ),
      ),
    );
    expect(
      results.every((r) => JSON.stringify(r) === JSON.stringify(invalid)),
    ).toBe(true);
    expect((await userRow(ids.resetuser)).password).toBe(before);
    expect(redis.store.has(otpKey)).toBe(false);
  });

  it('a new code replaces the old one and gets fresh tries', async () => {
    const first = await newCode();
    await s.auth
      .VerifyResetPasswordRequest('Next#3', PHONE, wrong(first))
      .catch(() => undefined);
    const second = await newCode();
    if (first !== second) {
      expect(
        await errorOf(() =>
          s.auth.VerifyResetPasswordRequest('Next#3', PHONE, first),
        ),
      ).toEqual(invalid);
    }
    expect(
      await errorOf(() =>
        s.auth.VerifyResetPasswordRequest('Next#3', PHONE, second),
      ),
    ).toBe('no error');
  });

  it('the +251 spelling finds the account stored as 09…, and shares its limits', async () => {
    mockedSendSMS.mockClear();
    await s.auth.resetPasswordRequest('+251911000009');
    expect(mockedSendSMS).toHaveBeenCalledTimes(1);
    const otp = redis.store.get(otpKey)!;
    expect(otp).toMatch(/^\d{6}$/);
    // The cooldown is per number, whatever the spelling.
    expect(await errorOf(() => s.auth.resetPasswordRequest(PHONE))).toEqual(
      tooMany('Please wait a minute before asking for another code.'),
    );
    expect(
      await errorOf(() =>
        s.auth.VerifyResetPasswordRequest('Spelled#1', '+251911000009', otp),
      ),
    ).toBe('no error');
    const row = await userRow(ids.resetuser);
    expect(await bcrypt.compare('Spelled#1', row.password!)).toBe(true);
  });

  it('a passenger row made at booking has no account to reset: it signs up instead', async () => {
    await prisma.user.create({
      data: {
        firstName: 'Booked',
        lastName: 'Rider',
        phone: '0988000091',
        role: 'PASSANGER',
        realm: 'PASSANGER',
      },
    });
    mockedSendSMS.mockClear();
    expect(await s.auth.resetPasswordRequest('0988000091')).toEqual({
      message:
        'If this phone number is registered, a one-time password has been sent to it.',
    });
    expect(mockedSendSMS).not.toHaveBeenCalled();
    expect(
      await errorOf(() =>
        s.auth.VerifyResetPasswordRequest('Booked#1', '0988000091', '123456'),
      ),
    ).toEqual(invalid);
  });
});

// ---------------------------------------------------------------- F16a

describe('F16a: user status and detail stay within the admin company', () => {
  const enabledOf = async (id: string) =>
    (
      await prisma.user.findUniqueOrThrow({
        where: { id },
        select: { enabled: true },
      })
    ).enabled;
  const driver = {
    userId: ids.sales1,
    role: 'DRIVER',
    realm: 'TRANSPORT_COMPANY',
    companyId: ids.company1,
  };

  it('a company admin toggles staff of their own company only', async () => {
    const before = await enabledOf(ids.sales2);
    await s.users.updateUserStatus(companyAdmin, ids.sales2);
    expect(await enabledOf(ids.sales2)).toBe(!before);
    await s.users.updateUserStatus(companyAdmin, ids.sales2);
    expect(await enabledOf(ids.sales2)).toBe(before);

    for (const target of [ids.sales3, ids.admin, randomUUID()]) {
      const was = await prisma.user.findUnique({
        where: { id: target },
        select: { enabled: true },
      });
      expect(
        await errorOf(() => s.users.updateUserStatus(companyAdmin, target)),
      ).toEqual({
        error: 'BadRequestException',
        status: 400,
        message: 'User not found.',
      });
      if (was) expect(await enabledOf(target)).toBe(was.enabled);
    }
  });

  it('nobody changes their own status; other roles get 403', async () => {
    for (const actor of [superAdmin, companyAdmin]) {
      expect(
        await errorOf(() => s.users.updateUserStatus(actor, actor.userId)),
      ).toEqual({
        error: 'BadRequestException',
        status: 400,
        message: 'You cannot change the status of your own account.',
      });
      expect(await enabledOf(actor.userId)).toBe(true);
    }
    expect(
      await errorOf(() => s.users.updateUserStatus(driver, ids.sales2)),
    ).toMatchObject({ error: 'ForbiddenException', status: 403 });
  });

  it('disabling ends the user sessions; enabling leaves them alone', async () => {
    const keys = [
      `auth:refreshToken:user:${ids.sales2}`,
      `auth:accessToken:user:${ids.sales2}`,
      `auth:otp:user:${ids.sales2}`,
    ];
    if (!(await enabledOf(ids.sales2))) {
      await s.users.updateUserStatus(superAdmin, ids.sales2);
    }
    for (const key of keys) await redis.set(key, 'live');
    const before = epochOf(ids.sales2);
    await s.users.updateUserStatus(superAdmin, ids.sales2);
    expect(await enabledOf(ids.sales2)).toBe(false);
    for (const key of keys) expect(await redis.get(key)).toBeNull();
    // every device's refresh token is from an ended epoch
    expect(epochOf(ids.sales2)).toBe(before + 1);

    await s.users.updateUserStatus(superAdmin, ids.sales2);
    expect(await enabledOf(ids.sales2)).toBe(true);
    expect(epochOf(ids.sales2)).toBe(before + 1);
  });

  it('a company admin sees users of their own company only; others are not found', async () => {
    expect((await s.users.getUserDetail(companyAdmin, ids.sales1)).id).toBe(
      ids.sales1,
    );
    for (const target of [ids.sales3, ids.admin]) {
      expect(
        await errorOf(() => s.users.getUserDetail(companyAdmin, target)),
      ).toMatchObject({ error: 'NotFoundException', status: 404 });
    }
    expect((await s.users.getUserDetail(superAdmin, ids.sales3)).id).toBe(
      ids.sales3,
    );
    expect(
      await errorOf(() => s.users.getUserDetail(driver, ids.sales1)),
    ).toMatchObject({ error: 'ForbiddenException', status: 403 });
  });
});

describe('2FA tokens and guards (F17)', () => {
  const ctx = {} as ExecutionContext;

  it('the JWT strategy keeps the purpose', async () => {
    const strategy = new JwtStrategy({
      get: () => 'test-access-secret',
    } as unknown as ConfigService);
    await expect(
      strategy.validate({
        sub: 'u1',
        role: 'SALES',
        realm: 'TRANSPORT_COMPANY',
        companyId: 'c1',
        purpose: 'otp',
      }),
    ).resolves.toEqual({
      userId: 'u1',
      role: 'SALES',
      realm: 'TRANSPORT_COMPANY',
      companyId: 'c1',
      purpose: 'otp',
    });
    await expect(
      strategy.validate({ sub: 'u1', sid: 's1', purpose: 'accessToken' }),
    ).resolves.toMatchObject({ userId: 'u1', sid: 's1' });
  });

  it('an OTP token is not an access token, and the reverse', () => {
    const access = new AccessTokenJWTGuard();
    const otp = new OTPVerifyJWTGuard();
    const otpUser = { userId: 'u1', purpose: 'otp' };
    const accessUser = { userId: 'u1', role: 'SALES', purpose: 'accessToken' };

    expect(() =>
      access.handleRequest<unknown>(null, otpUser, null, ctx),
    ).toThrow('Unauthorized');
    expect(access.handleRequest<unknown>(null, accessUser, null, ctx)).toBe(
      accessUser,
    );

    expect(otp.handleRequest<unknown>(null, otpUser, null, ctx)).toBe(otpUser);
    expect(() =>
      otp.handleRequest<unknown>(null, accessUser, null, ctx),
    ).toThrow('Invalid OTP token');
    expect(() => otp.handleRequest<unknown>(null, false, null, ctx)).toThrow(
      'Unauthorized',
    );
  });

  it('VerifyOtpDTO: six digits as text; a number keeps its leading zeros', async () => {
    const check = async (otp: unknown) => {
      const dto = plainToInstance(
        VerifyOtpDTO,
        { otp },
        { enableImplicitConversion: true },
      );
      const errors = await validate(dto);
      return errors.length ? 'invalid' : dto.otp;
    };
    expect(await check('012345')).toBe('012345');
    expect(await check(12345)).toBe('012345');
    expect(await check(987654)).toBe('987654');
    expect(await check('12345')).toBe('invalid');
    expect(await check('1234567')).toBe('invalid');
    expect(await check('12a456')).toBe('invalid');
    expect(await check(1234567)).toBe('invalid');
    expect(await check(undefined)).toBe('invalid');
  });
});

describe('refresh token rotation and session revocation (F18)', () => {
  type Tokens = { accessToken: string; refreshToken: string };
  const refused = {
    thrown: {
      error: 'UnauthorizedException',
      status: 401,
      message: 'Refresh token revoked or expired',
    },
  };
  const login = async () =>
    (await s.auth.login({
      phone: '0911000001',
      password: PASSWORDS.current,
    })) as Tokens & { success: boolean };

  it('only the latest token rotates; the old one fails after its grace use', async () => {
    const first = await login();
    const second = (await s.auth.refreshToken(
      ids.companyAdmin,
      first.refreshToken,
    )) as Tokens;
    expect(second.refreshToken).not.toBe(first.refreshToken);
    const session = sessionKeyOf(first.refreshToken);
    expect(sessionKeyOf(second.refreshToken)).toBe(session);
    expect(redis.store.get(session)).toBe(second.refreshToken);
    expect(token(second.accessToken)).toMatchObject({
      sub: '<companyAdmin>',
      purpose: 'accessToken',
    });

    // a parallel request with the first token, within the grace period,
    // gets the same replacement and nothing rotates again
    const parallel = (await s.auth.refreshToken(
      ids.companyAdmin,
      first.refreshToken,
    )) as Tokens;
    expect(parallel.refreshToken).toBe(second.refreshToken);
    expect(redis.store.get(session)).toBe(second.refreshToken);

    // the next rotation: the first token is now two generations old
    const third = (await s.auth.refreshToken(
      ids.companyAdmin,
      second.refreshToken,
    )) as Tokens;
    expect(third.refreshToken).not.toBe(second.refreshToken);
    expect(
      await settle(() =>
        s.auth.refreshToken(ids.companyAdmin, first.refreshToken),
      ),
    ).toEqual(refused);

    // the grace period over (the fake redis has no expiry: drop the link)
    for (const k of [...redis.store.keys()]) {
      if (k.startsWith('auth:refreshToken:next:')) redis.store.delete(k);
    }
    expect(
      await settle(() =>
        s.auth.refreshToken(ids.companyAdmin, second.refreshToken),
      ),
    ).toEqual(refused);
    // a token never issued
    expect(
      await settle(() => s.auth.refreshToken(ids.companyAdmin, 'forged')),
    ).toEqual(refused);
    // the latest still works
    await expect(
      s.auth.refreshToken(ids.companyAdmin, third.refreshToken),
    ).resolves.toHaveProperty('accessToken');
  });

  it('parallel refreshes with one token all get the same replacement', async () => {
    const first = await login();
    const results = (await Promise.all(
      [1, 2, 3].map(() =>
        s.auth.refreshToken(ids.companyAdmin, first.refreshToken),
      ),
    )) as Tokens[];
    const issued = new Set(results.map((r) => r.refreshToken));
    expect(issued.size).toBe(1);
    expect(redis.store.get(sessionKeyOf(first.refreshToken))).toBe(
      results[0].refreshToken,
    );
  });

  it('refuses a token that is forged, for another user, or without a session', async () => {
    const first = await login();
    // signed with the access secret instead of the refresh secret
    const { sub, sid, epoch } = jwt.decode<{
      sub: string;
      sid: string;
      epoch: number;
    }>(first.refreshToken);
    const forged = jwt.sign({ sub, sid, epoch, purpose: 'refreshToken' });
    // a token issued before sessions were per device: no sid
    const legacy = jwt.sign(
      { sub, jti: 'j', purpose: 'refreshToken' },
      { secret: process.env.JWT_REFRESH_SECRET },
    );
    redis.store.set(`auth:refreshToken:user:${sub}`, legacy);
    for (const presented of [forged, legacy, first.accessToken]) {
      expect(
        await settle(() => s.auth.refreshToken(ids.companyAdmin, presented)),
      ).toEqual(refused);
    }
    redis.store.delete(`auth:refreshToken:user:${sub}`);
    // the right token presented for another user
    expect(
      await settle(() => s.auth.refreshToken(ids.admin, first.refreshToken)),
    ).toEqual(refused);
    // the session itself is untouched
    await expect(
      s.auth.refreshToken(ids.companyAdmin, first.refreshToken),
    ).resolves.toHaveProperty('accessToken');
  });

  it('each login is its own session: logout ends only that device', async () => {
    const phone = await login();
    const laptop = await login();
    expect(sessionKeyOf(phone.refreshToken)).not.toBe(
      sessionKeyOf(laptop.refreshToken),
    );
    // a new login leaves the other device signed in
    await expect(
      s.auth.refreshToken(ids.companyAdmin, phone.refreshToken),
    ).resolves.toHaveProperty('accessToken');

    const sid = jwt.decode<{ sid: string }>(laptop.accessToken).sid;
    await s.auth.logout(ids.companyAdmin, sid);
    expect(
      await settle(() =>
        s.auth.refreshToken(ids.companyAdmin, laptop.refreshToken),
      ),
    ).toEqual(refused);
    expect(redis.store.has(sessionKeyOf(phone.refreshToken))).toBe(true);
  });

  it('after a disabled account, refresh is refused', async () => {
    const c = await login();

    await prisma.user.update({
      where: { id: ids.companyAdmin },
      data: { enabled: false },
    });
    try {
      expect(
        await settle(() =>
          s.auth.refreshToken(ids.companyAdmin, c.refreshToken),
        ),
      ).toEqual(refused);
      expect(redis.store.has(sessionKeyOf(c.refreshToken))).toBe(false);
    } finally {
      await prisma.user.update({
        where: { id: ids.companyAdmin },
        data: { enabled: true },
      });
    }
  });

  it('changePassword ends every session and starts a new one', async () => {
    const before = await login();
    const otherDevice = await login();
    redis.store.set(`auth:otp:user:${ids.companyAdmin}`, '123456');
    const result = (await s.auth.changePassword(
      ids.companyAdmin,
      PASSWORDS.current,
      'Changed#9',
    )) as { message: string; tokens: Tokens };
    expect(result.message).toBe('your password is successfully changed');
    expect(token(result.tokens.accessToken)).toMatchObject({
      sub: '<companyAdmin>',
      purpose: 'accessToken',
      passwordSet: true,
    });
    expect(redis.store.get(sessionKeyOf(result.tokens.refreshToken))).toBe(
      result.tokens.refreshToken,
    );
    expect(redis.store.has(`auth:otp:user:${ids.companyAdmin}`)).toBe(false);
    for (const old of [before, otherDevice]) {
      expect(
        await settle(() =>
          s.auth.refreshToken(ids.companyAdmin, old.refreshToken),
        ),
      ).toEqual(refused);
    }
    await expect(
      s.auth.refreshToken(ids.companyAdmin, result.tokens.refreshToken),
    ).resolves.toHaveProperty('accessToken');

    // put the seeded password back for later tests
    await prisma.user.update({
      where: { id: ids.companyAdmin },
      data: { password: currentHash },
    });
  });

  it('the refresh strategy passes the token on and checks its purpose', () => {
    const strategy = new RefreshJwtStrategy();
    const req = { cookies: { refresh_token: 'raw-token' }, headers: {} };
    expect(
      strategy.validate(req as never, { sub: 'u1', purpose: 'refreshToken' }),
    ).toEqual({ sub: 'u1', purpose: 'refreshToken', token: 'raw-token' });
    expect(() =>
      strategy.validate(req as never, { sub: 'u1', purpose: 'accessToken' }),
    ).toThrow('Invalid refresh token');
  });
});

describe('F28: passenger sign-up with an SMS code; claims the passwordless user of the number', () => {
  const REPLY = {
    message:
      'A message has been sent to this phone number. Follow it to finish signing up.',
  };
  const ALREADY =
    'This phone number already has an account. Log in, or use Forgot password to set a new password.';
  const invalid = {
    error: 'UnauthorizedException',
    status: 401,
    message: 'The code is invalid or has expired.',
  };
  const codeKey = (phone: string) => `auth:register-otp:phone:${phone}`;
  /** Forget every sign-up limit, as if time had passed. */
  const clearKeys = () => {
    for (const key of [...redis.store.keys()]) {
      if (key.startsWith('auth:register')) redis.store.delete(key);
    }
  };
  const confirm = (
    phone: string,
    otp: string,
    over: object = {},
    channel: 'web' | 'mobile' = 'web',
  ) =>
    s.auth.registerConfirm(
      {
        phone,
        otp,
        firstName: ' Abebe ',
        lastName: 'Kebede ',
        password: 'secret-1',
        ...over,
      },
      channel,
    );

  beforeEach(() => {
    clearKeys();
    mockedSendSMS.mockClear();
  });

  it('a new number gets a code (either spelling); one request a minute', async () => {
    expect(await s.auth.registerRequest('+251988000001')).toEqual(REPLY);
    const code = redis.store.get(codeKey('0988000001'))!;
    expect(code).toMatch(/^\d{6}$/);
    expect(mockedSendSMS.mock.calls).toEqual([
      ['0988000001', `Your sign-up code is ${code}. It expires in 5 minutes.`],
    ]);
    expect(await errorOf(() => s.auth.registerRequest('0988000001'))).toEqual({
      error: 'HttpException',
      status: 429,
      message: 'Please wait a minute before asking for another code.',
    });
  });

  it('a number with an account (or a staff user) gets the same reply, an SMS to log in, and no code', async () => {
    const staff = await prisma.user.create({
      data: {
        firstName: 'No',
        lastName: 'Password',
        phone: '0988000003',
        role: 'DRIVER',
        realm: 'TRANSPORT_COMPANY',
      },
    });
    for (const phone of ['0911000009', staff.phone]) {
      mockedSendSMS.mockClear();
      expect(await s.auth.registerRequest(phone)).toEqual(REPLY);
      expect(mockedSendSMS.mock.calls).toEqual([[phone, ALREADY]]);
      expect(redis.store.has(codeKey(phone))).toBe(false);
    }
  });

  it('the right code makes a passenger account and starts a session; the code works once', async () => {
    await s.auth.registerRequest('0988000001');
    const code = redis.store.get(codeKey('0988000001'))!;
    expect(
      await errorOf(() =>
        confirm('0988000001', code === '000000' ? '111111' : '000000'),
      ),
    ).toEqual(invalid);

    const tokens = await confirm('+251988000001', code);
    // F53: the token carries no phone (the profile is read from /auth/me)
    expect(token(tokens.accessToken)).not.toHaveProperty('phone');
    expect(token(tokens.accessToken)).toMatchObject({
      passwordSet: true,
      role: 'PASSANGER',
      realm: 'PASSANGER',
      purpose: 'accessToken',
    });
    const user = await prisma.user.findUniqueOrThrow({
      where: { phone: '0988000001' },
    });
    expect(user).toMatchObject({
      firstName: 'Abebe',
      lastName: 'Kebede',
      role: 'PASSANGER',
      realm: 'PASSANGER',
      passwordSet: true,
      enabled: true,
      companyId: null,
    });
    expect(await bcrypt.compare('secret-1', user.password!)).toBe(true);
    expect(user.passwordHistory).toEqual([user.password]);
    expect(redis.store.get(sessionKeyOf(tokens.refreshToken))).toBe(
      tokens.refreshToken,
    );

    expect(await errorOf(() => confirm('0988000001', code))).toEqual(invalid);
    // now it has an account
    clearKeys();
    mockedSendSMS.mockClear();
    await s.auth.registerRequest('0988000001');
    expect(mockedSendSMS.mock.calls).toEqual([['0988000001', ALREADY]]);
  });

  it('an optional email is kept (trimmed, lower case); none keeps what the user had', async () => {
    await s.auth.registerRequest('0988000011');
    await confirm('0988000011', redis.store.get(codeKey('0988000011'))!, {
      email: '  Abebe.K@Example.COM ',
    });
    expect(
      (
        await prisma.user.findUniqueOrThrow({
          where: { phone: '0988000011' },
        })
      ).email,
    ).toBe('abebe.k@example.com');

    const guest = await prisma.user.create({
      data: {
        firstName: 'Guest',
        lastName: 'Mail',
        phone: '0988000012',
        email: 'kept@example.com',
        role: 'PASSANGER',
        realm: 'PASSANGER',
      },
    });
    await s.auth.registerRequest('0988000012');
    await confirm('0988000012', redis.store.get(codeKey('0988000012'))!);
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: guest.id } })).email,
    ).toBe('kept@example.com');
  });

  it('the passwordless passenger user made at booking (F26) is taken over, keeping its id', async () => {
    const guest = await prisma.user.create({
      data: {
        firstName: 'Guest',
        lastName: 'Contact',
        phone: '0988000002',
        role: 'PASSANGER',
        realm: 'PASSANGER',
      },
    });
    await s.auth.registerRequest('0988000002');
    await confirm('0988000002', redis.store.get(codeKey('0988000002'))!);
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: guest.id },
    });
    expect(after).toMatchObject({
      firstName: 'Abebe',
      lastName: 'Kebede',
      passwordSet: true,
    });
    expect(await prisma.user.count({ where: { phone: '0988000002' } })).toBe(1);
  });

  it('a password set meanwhile wins: 409, nothing changed', async () => {
    const guest = await prisma.user.create({
      data: {
        firstName: 'Race',
        lastName: 'Case',
        phone: '0988000004',
        role: 'PASSANGER',
        realm: 'PASSANGER',
      },
    });
    await s.auth.registerRequest('0988000004');
    const code = redis.store.get(codeKey('0988000004'))!;
    await prisma.user.update({
      where: { id: guest.id },
      data: { password: 'set-by-reset' },
    });
    expect(await errorOf(() => confirm('0988000004', code))).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'This phone number already has an account.',
    });
    expect(
      await prisma.user.findUniqueOrThrow({ where: { id: guest.id } }),
    ).toMatchObject({ firstName: 'Race', password: 'set-by-reset' });
  });

  it('five wrong tries use up the code', async () => {
    await s.auth.registerRequest('0988000005');
    const code = redis.store.get(codeKey('0988000005'))!;
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      expect(await errorOf(() => confirm('0988000005', wrong))).toEqual(
        invalid,
      );
    }
    expect(await errorOf(() => confirm('0988000005', code))).toEqual(invalid);
    expect(await prisma.user.count({ where: { phone: '0988000005' } })).toBe(0);
  });

  it('the request body: Ethiopian mobile number, names, matching passwords', async () => {
    const errorsFor = async (over: object) =>
      (
        await validate(
          plainToInstance(RegisterConfirmDto, {
            phone: '0988000001',
            otp: '123456',
            firstName: 'A',
            lastName: 'B',
            password: 'secret-1',
            confirmPassword: 'secret-1',
            acceptTerms: true,
            ...over,
          }),
        )
      ).flatMap((e) => Object.values(e.constraints ?? {}));
    expect(await errorsFor({})).toEqual([]);
    expect(await errorsFor({ phone: '12345' })).toEqual([
      'phone must be an Ethiopian mobile number such as 0911223344 or +251911223344',
    ]);
    expect(await errorsFor({ confirmPassword: 'other' })).toEqual([
      'Confirm password must match password',
    ]);
    expect(await errorsFor({ firstName: '' })).toEqual([
      'firstName should not be empty',
    ]);
    // At least 8 characters (decision 2026-12-31).
    expect(
      await errorsFor({ password: 'short12', confirmPassword: 'short12' }),
    ).toEqual(['Password must be at least 8 characters']);
    // The sign-up box must be ticked.
    const noConsent =
      'Agree to the booking terms and SMS boarding notifications to create an account';
    expect(await errorsFor({ acceptTerms: undefined })).toEqual([noConsent]);
    expect(await errorsFor({ acceptTerms: false })).toEqual([noConsent]);
  });

  it('records both sign-up consents with the terms version and where they were given', async () => {
    await s.auth.registerRequest('0988000090');
    const code = redis.store.get(codeKey('0988000090'))!;
    await confirm('0988000090', code, {}, 'mobile');
    const user = await prisma.user.findFirstOrThrow({
      where: { phone: '0988000090' },
    });
    const consents = await prisma.userConsent.findMany({
      where: { userId: user.id },
      orderBy: { kind: 'asc' },
    });
    expect(
      consents.map(({ kind, version, channel }) => ({
        kind,
        version,
        channel,
      })),
    ).toEqual([
      { kind: 'booking_terms', version: TERMS_VERSION, channel: 'mobile' },
      { kind: 'sms_notifications', version: TERMS_VERSION, channel: 'mobile' },
    ]);
  });
});

// ---------------------------------------------------------------- F53
describe('F53: minimal token claims and the first password change enforced by the API', () => {
  const pending = {
    userId: 'u1',
    role: 'SALES',
    purpose: 'accessToken',
    passwordSet: false,
  };
  /** The context of a controller route, by class and method name. */
  const at = (cls: { prototype: object }, name: string) =>
    ({
      getHandler: () => (cls.prototype as Record<string, unknown>)[name],
      getClass: () => cls,
    }) as unknown as ExecutionContext;

  it('access tokens carry only the claims authorization and routing need', async () => {
    const login = (await s.auth.login({
      phone: '0911000000',
      password: PASSWORDS.current,
    })) as { accessToken: string; refreshToken: string };
    const refreshed = (await s.auth.refreshToken(
      ids.admin,
      login.refreshToken,
    )) as { accessToken: string };
    for (const raw of [login.accessToken, refreshed.accessToken]) {
      const payload = jwt.decode<Record<string, unknown>>(raw);
      expect(Object.keys(payload).sort()).toEqual([
        'companyId',
        'exp',
        'iat',
        'passwordSet',
        'purpose',
        'realm',
        'role',
        'sid',
        'sub',
      ]);
    }
  });

  it('the JWT strategy passes passwordSet on', async () => {
    const strategy = new JwtStrategy({
      get: () => 'test-access-secret',
    } as unknown as ConfigService);
    expect(
      await strategy.validate({
        sub: 'u1',
        purpose: 'accessToken',
        passwordSet: false,
      }),
    ).toMatchObject({ userId: 'u1', passwordSet: false });
  });

  it('a user who must change their password reaches only me, change-password and logout', () => {
    const guards = [
      new AccessTokenJWTGuard(),
      new OptionalAccessTokenJWTGuard(),
    ];
    for (const guard of guards) {
      for (const route of ['me', 'changePassword', 'logout']) {
        expect(
          guard.handleRequest<unknown>(
            null,
            pending,
            null,
            at(AuthController, route),
          ),
        ).toBe(pending);
      }
      for (const route of [
        [BookingController, 'createTrip'],
        [UserController, 'createUser'],
      ]) {
        expect(() =>
          guard.handleRequest<unknown>(
            null,
            pending,
            null,
            at(...(route as [{ prototype: object }, string])),
          ),
        ).toThrow('Change your password first.');
      }
      // a set password, or an older token without the claim, is not limited
      for (const user of [
        { ...pending, passwordSet: true },
        { userId: 'u1', purpose: 'accessToken' },
      ]) {
        expect(
          guard.handleRequest<unknown>(
            null,
            user,
            null,
            at(BookingController, 'createTrip'),
          ),
        ).toBe(user);
      }
    }
    try {
      new AccessTokenJWTGuard().handleRequest<unknown>(
        null,
        pending,
        null,
        at(BookingController, 'createTrip'),
      );
    } catch (e) {
      expect((e as HttpException).getStatus()).toBe(403);
    }
  });
});

// ---------------------------------------------------------------- F55
describe('F55: a refused route does not reveal its roles or the caller', () => {
  const at = (
    user: object | undefined,
    requirements: object | undefined,
  ): ExecutionContext => {
    const handler = () => undefined;
    if (requirements) Reflect.defineMetadata(ACCESS_KEY, requirements, handler);
    class SomeController {}
    return {
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
      getHandler: () => handler,
      getClass: () => SomeController,
    } as unknown as ExecutionContext;
  };
  const guard = new AccessGuard(new Reflector());
  const failure = (ctx: ExecutionContext) => {
    try {
      guard.canActivate(ctx);
      return 'allowed';
    } catch (e) {
      const err = e as HttpException;
      return { status: err.getStatus(), message: err.message };
    }
  };
  const sales = { userId: 'u1', realm: 'TRANSPORT_COMPANY', role: 'SALES' };

  it('a wrong role gets the same 403 as a route without rules, with no details', () => {
    const denied = {
      status: 403,
      message: "You don't have access to this resource.",
    };
    expect(
      failure(
        at(sales, { realms: ['SYSTEM'], roles: ['SUPER_ADMIN'], mode: 'AND' }),
      ),
    ).toEqual(denied);
    expect(
      failure(
        at(sales, { realms: ['SYSTEM'], roles: ['SUPER_ADMIN'], mode: 'OR' }),
      ),
    ).toEqual(denied);
    expect(failure(at(sales, undefined))).toEqual(denied);
    expect(
      failure(at(sales, { realms: ['TRANSPORT_COMPANY'], roles: ['SALES'] })),
    ).toBe('allowed');
    expect(failure(at(undefined, { realms: ['*'], roles: ['*'] }))).toEqual({
      status: 401,
      message: 'User not authenticated',
    });
  });
});

describe('F57: a user without a password is refused, not a server error', () => {
  it('login and change-password reply as for a wrong password', async () => {
    const user = await prisma.user.create({
      data: {
        firstName: 'No',
        lastName: 'Password',
        phone: '0988000057',
        role: 'DRIVER',
        realm: 'TRANSPORT_COMPANY',
      },
    });
    try {
      expect(
        await settle(() =>
          s.auth.login({ phone: user.phone, password: PASSWORDS.current }),
        ),
      ).toEqual({
        thrown: {
          error: 'UnauthorizedException',
          status: 401,
          message: 'Invalid phone number or password',
        },
      });
      expect(
        await settle(() =>
          s.auth.changePassword(user.id, PASSWORDS.current, 'New#57pass'),
        ),
      ).toEqual({
        thrown: {
          error: 'BadRequestException',
          status: 400,
          message: 'Invalid current password',
        },
      });
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});

describe('F51: the user changes in this file are in the audit log', () => {
  it('records each action under the changed row and its company', async () => {
    const rows = await prisma.$queryRaw<
      { action: string; entries: number; matched: number; wrong: number }[]
    >`
      SELECT a.action, count(*)::int AS entries, count(e.id)::int AS matched,
             count(*) FILTER (WHERE e.id IS NOT NULL
                                AND a."companyId" IS DISTINCT FROM e."companyId")::int AS wrong
      FROM audit_logs a
      LEFT JOIN users e ON e.id = a."entityId"
      -- the Chapa fee seeded by the gateway_fees migration is not this file's
      WHERE a."entityType" <> 'gateway_fee'
      GROUP BY a.action ORDER BY a.action`;
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'user.created',
        'user.status_changed',
        'user.updated',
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

describe('AuthService login: phone spellings', () => {
  it('a number stored as +2519… signs in as 09… and the reverse; both spellings share one failure count', async () => {
    const plusId = randomUUID();
    const localId = randomUUID();
    // staff accounts keep the number as it was typed when they were created
    await seedUser(prisma, {
      id: plusId,
      first: 'Plus',
      email: 'plus@selam.test',
      phone: '+251922000777',
      companyId: ids.company1,
      n: 40,
    });
    await seedUser(prisma, {
      id: localId,
      first: 'Local',
      email: 'local@selam.test',
      phone: '0922000778',
      companyId: ids.company1,
      n: 41,
    });
    const failures = 'auth:login-failures:phone:0922000777';
    try {
      for (const phone of ['0922000777', '+251922000777', ' 0922000777 ']) {
        const result = (await s.auth.login({
          phone,
          password: PASSWORDS.current,
        })) as { refreshToken: string };
        expect(jwt.decode<{ sub: string }>(result.refreshToken).sub).toBe(
          plusId,
        );
        expect(redis.store.get(sessionKeyOf(result.refreshToken))).toBe(
          result.refreshToken,
        );
      }

      const result = (await s.auth.login({
        phone: '+251922000778',
        password: PASSWORDS.current,
      })) as { refreshToken: string };
      expect(jwt.decode<{ sub: string }>(result.refreshToken).sub).toBe(
        localId,
      );
      expect(redis.store.get(sessionKeyOf(result.refreshToken))).toBe(
        result.refreshToken,
      );

      // a wrong password under either spelling counts against the same number
      for (const phone of ['+251922000777', '0922000777']) {
        expect(
          await settle(() => s.auth.login({ phone, password: 'wrong' })),
        ).toMatchObject({ thrown: { status: 401 } });
      }
      expect(redis.store.get(failures)).toBe('2');
      expect(redis.store.has('auth:login-failures:phone:+251922000777')).toBe(
        false,
      );
    } finally {
      redis.store.delete(failures);
      for (const id of [plusId, localId]) {
        for (const k of sessionKeysOf(redis, id)) redis.store.delete(k);
      }
      await prisma.user.deleteMany({
        where: { id: { in: [plusId, localId] } },
      });
    }
  });
});

describe('AuthService getMe: the profile page extras', () => {
  const p = {
    driver: randomUUID(),
    conductor: randomUUID(),
    idle: randomUUID(),
    driverRow: randomUUID(),
    cityA: randomUUID(),
    cityB: randomUUID(),
    termA: randomUUID(),
    termB: randomUUID(),
    model: randomUUID(),
    busOld: randomUUID(),
    busNow: randomUUID(),
    busTrip: randomUUID(),
    busLater: randomUUID(),
    route: randomUUID(),
  };
  const hours = (h: number) => new Date(Date.now() + h * 3600_000);

  beforeAll(async () => {
    for (const [id, first, phone, role, n] of [
      [p.driver, 'Drive', '0922000801', 'DRIVER', 42],
      [p.conductor, 'Conduct', '0922000802', 'CONDUCTOR', 43],
      [p.idle, 'Idle', '0922000803', 'CONDUCTOR', 44],
    ] as const) {
      await seedUser(prisma, {
        id,
        first,
        email: `${first.toLowerCase()}@selam.test`,
        phone,
        companyId: ids.company1,
        n,
        role,
      });
    }
    await prisma.$executeRaw`
      INSERT INTO cities (id, region, "cityName", "createdAt", "updatedAt") VALUES
        (${p.cityA}::uuid, 'Addis Ababa', 'Addis Ababa', ${day(1)}, ${day(1)}),
        (${p.cityB}::uuid, 'Oromia', 'Adama', ${day(1)}, ${day(1)})`;
    await prisma.$executeRaw`
      INSERT INTO terminals (id, name, "isActive", "cityId", "createdAt", "updatedAt") VALUES
        (${p.termA}::uuid, 'Lamberet', true, ${p.cityA}::uuid, ${day(1)}, ${day(1)}),
        (${p.termB}::uuid, 'Adama Main', true, ${p.cityB}::uuid, ${day(1)}, ${day(1)})`;
    await prisma.$executeRaw`
      INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats",
                              class, amenities, enabled, "createdById", "createdAt", "updatedAt")
      VALUES (${p.model}::uuid, 'ZK6122', 'Yutong', 2022, 49, 'vip'::bus_models_class_enum,
              '{"ac":true,"wifi":true,"tv":false}'::json, true, ${ids.admin}::uuid,
              ${day(1)}, ${day(1)})`;
    for (const [id, plate, num] of [
      [p.busOld, 'PF-OLD', 'B-1'],
      [p.busNow, 'PF-NOW', 'B-2'],
      [p.busTrip, 'PF-TRIP', 'B-3'],
      [p.busLater, 'PF-LATER', 'B-4'],
    ] as const) {
      await prisma.$executeRaw`
        INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber",
                           "createdById", "createdAt", "updatedAt")
        VALUES (${id}::uuid, ${ids.company1}::uuid, ${p.model}::uuid, ${plate}, ${num},
                ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
    }
    await prisma.$executeRaw`
      INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass",
                           "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn",
                           "createdAt", "updatedAt")
      VALUES (${p.driverRow}::uuid, ${ids.company1}::uuid, ${p.driver}::uuid, 'DL-801',
              'Grade 5', ${ids.admin}::uuid, ${day(2)}, ${day(3)}, ${day(1)}, ${day(1)})`;
    // an ended assignment and the current one
    await prisma.$executeRaw`
      INSERT INTO driver_bus ("driverId", "busId", "isActive", "assignedAt", "unassignedAt",
                              "createdAt", "updatedAt") VALUES
        (${p.driverRow}::uuid, ${p.busOld}::uuid, false, ${day(1)}, ${day(2)}, ${day(1)}, ${day(2)}),
        (${p.driverRow}::uuid, ${p.busNow}::uuid, true, ${day(2)}, NULL, ${day(2)}, ${day(2)})`;
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId",
                          "destinationCityId", "destinationTerminalId", distance, price,
                          "isActive", "estimatedDurationMinutes", "createdById",
                          "createdAt", "updatedAt")
      VALUES (${p.route}::uuid, ${ids.company1}::uuid, ${p.cityA}::uuid, ${p.termA}::uuid,
              ${p.cityB}::uuid, ${p.termB}::uuid, 100, 350, true, 120, ${ids.admin}::uuid,
              ${day(1)}, ${day(1)})`;
    // the conductor's trips: done, cancelled, under way (the one shown), later
    for (const [bus, status, from, to] of [
      [p.busOld, 'completed', -30, -28],
      [p.busOld, 'cancelled', 1, 3],
      [p.busTrip, 'on_time', -1, 1],
      [p.busLater, 'scheduled', 5, 7],
    ] as const) {
      await prisma.$executeRaw`
        INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                           "originTerminalId", "destinationCityId", "destinationTerminalId",
                           "baseFare", "currentFare", status, "departureTime", "arrivalTime",
                           "conductorId", "createdAt", "updatedAt")
        VALUES (${randomUUID()}::uuid, ${ids.company1}::uuid, ${p.route}::uuid, ${bus}::uuid,
                ${p.driverRow}::uuid, ${p.cityA}::uuid, ${p.termA}::uuid, ${p.cityB}::uuid,
                ${p.termB}::uuid, 350, 350, ${status}::trips_status_enum, ${hours(from)},
                ${hours(to)}, ${p.conductor}::uuid, ${day(1)}, ${day(1)})`;
    }
  });

  afterAll(async () => {
    await prisma.trip.deleteMany({ where: { routeId: p.route } });
    await prisma.route.deleteMany({ where: { id: p.route } });
    await prisma.driverBus.deleteMany({ where: { driverId: p.driverRow } });
    await prisma.driver.deleteMany({ where: { id: p.driverRow } });
    await prisma.bus.deleteMany({ where: { busModelId: p.model } });
    await prisma.busModel.deleteMany({ where: { id: p.model } });
    await prisma.terminal.deleteMany({
      where: { id: { in: [p.termA, p.termB] } },
    });
    await prisma.city.deleteMany({ where: { id: { in: [p.cityA, p.cityB] } } });
    for (const id of [p.driver, p.conductor, p.idle]) {
      for (const k of sessionKeysOf(redis, id)) redis.store.delete(k);
    }
    await prisma.user.deleteMany({
      where: { id: { in: [p.driver, p.conductor, p.idle] } },
    });
  });

  it('a driver gets their license and the bus of their active assignment', async () => {
    const me = await s.auth.getMe(p.driver);
    expect(me.fanNumber).toBe('FAN');
    expect(me.driverLicense).toEqual({
      licenseNumber: 'DL-801',
      licenseClass: 'Grade 5',
      issuedOn: day(2),
      expiresOn: day(3),
      status: 'ACTIVE',
    });
    expect(me.assignedBus).toEqual({
      busNumber: 'B-2',
      plateNumber: 'PF-NOW',
      status: 'active',
      manufacturer: 'Yutong',
      model: 'ZK6122',
      totalSeats: 49,
      // mobile driver profile (2027-01-01): class and the amenities that are on
      busClass: 'vip',
      amenities: ['ac', 'wifi'],
      trip: null,
    });
  });

  it('a conductor gets the bus of the trip under way, not a finished, cancelled or later one', async () => {
    const me = await s.auth.getMe(p.conductor);
    expect(me.driverLicense).toBeNull();
    expect(me.assignedBus).toMatchObject({
      busNumber: 'B-3',
      plateNumber: 'PF-TRIP',
      trip: { origin: 'Addis Ababa', destination: 'Adama' },
    });
  });

  it('a conductor with no coming trip, and other roles, get no bus', async () => {
    expect((await s.auth.getMe(p.idle)).assignedBus).toBeNull();
    const admin = await s.auth.getMe(ids.companyAdmin);
    expect(admin.assignedBus).toBeNull();
    expect(admin.driverLicense).toBeNull();
  });

  it('a finished sign-in records lastLogin; a wrong password does not', async () => {
    const before = (await s.auth.getMe(p.idle)).lastLogin;
    expect(
      await settle(() =>
        s.auth.login({ phone: '0922000803', password: 'wrong' }),
      ),
    ).toMatchObject({ thrown: { status: 401 } });
    expect((await s.auth.getMe(p.idle)).lastLogin).toEqual(before);
    redis.store.delete('auth:login-failures:phone:0922000803');

    const start = Date.now();
    await s.auth.login({ phone: '0922000803', password: PASSWORDS.current });
    const after = (await s.auth.getMe(p.idle)).lastLogin;
    expect(after?.getTime()).toBeGreaterThanOrEqual(start - 1000);
  });
});

// ---------------------------------------------------------------- users pages

describe('Users pages: list, cards, detail, status, duty and licence (2026-12-26)', () => {
  const company3 = randomUUID();
  const company3Admin = {
    userId: '',
    role: 'COMPANY_ADMIN',
    realm: 'TRANSPORT_COMPANY',
    companyId: company3,
  };
  const p = {
    driver: '0933000001',
    conductor: '0933000002',
    sales: '0933000003',
    admin2: '0933000004',
  };
  const licence = (over: Partial<DriverLicenseDTO> = {}): DriverLicenseDTO =>
    Object.assign(new DriverLicenseDTO(), {
      licenseNumber: 'ETH-DL-900001',
      licenseClass: 'Public 1',
      issuedOn: new Date('2023-01-14'),
      expiresOn: new Date('2028-01-13'),
      ...over,
    });
  const staff = (
    phone: string,
    role: ROLE,
    over: Partial<CreateUserDTO> = {},
  ) =>
    s.users.createUser({
      actor: company3Admin,
      data: newUser({
        phone,
        role,
        email: `${phone}@c3.test`,
        firstName: `F${phone.slice(-2)}`,
        lastName: 'Crew',
        ...over,
      }),
    });
  const query = (over: Partial<StaffListQueryDto> = {}) =>
    Object.assign(new StaffListQueryDto(), { page: 1, limit: 50, ...over });
  const userId = async (phone: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { phone } })).id;

  beforeAll(async () => {
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "tradeName", "phoneNumber", region,
                                       city, status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${company3}::uuid, 'LIC-3', 'Abay Bus', 'Abay Bus', '0911111113', 'Amhara', 'Bahir Dar',
              'ACTIVE'::transport_companies_status_enum, 7.5, ${day(3)}, ${day(3)})`;
    const admin = await prisma.user.create({
      data: {
        firstName: 'Hiwot',
        lastName: 'Admin',
        phone: '0933000000',
        role: 'COMPANY_ADMIN',
        realm: 'TRANSPORT_COMPANY',
        companyId: company3,
      },
    });
    company3Admin.userId = admin.id;
  });

  it('creates a driver with their licence in one step; refuses a missing, misplaced or bad licence', async () => {
    expect(await errorOf(() => staff(p.driver, ROLE.DRIVER))).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        'A driver needs their licence: number, class, issue and expiry dates.',
    });
    expect(
      await errorOf(() => staff(p.sales, ROLE.SALES, { driver: licence() })),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'Only a driver has licence details.',
    });
    expect(
      await errorOf(() =>
        staff(p.driver, ROLE.DRIVER, {
          driver: licence({ expiresOn: new Date('2022-01-01') }),
        }),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'The licence expiry date must be after its issue date.',
    });
    expect(
      await prisma.user.count({
        where: { phone: { in: [p.driver, p.sales] } },
      }),
    ).toBe(0);

    await staff(p.driver, ROLE.DRIVER, { driver: licence(), enable2FA: true });
    const row = await prisma.user.findUniqueOrThrow({
      where: { phone: p.driver },
      select: { role: true, companyId: true, enable2FA: true, driver: true },
    });
    expect(row).toMatchObject({
      role: 'DRIVER',
      companyId: company3,
      enable2FA: true,
      driver: {
        companyId: company3,
        licenseNumber: 'ETH-DL-900001',
        licenseClass: 'Public 1',
        status: 'ACTIVE',
        createdById: company3Admin.userId,
      },
    });
    // The same licence number again is a conflict, and nothing is written.
    expect(
      await errorOf(() =>
        staff('0933000009', ROLE.DRIVER, { driver: licence() }),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'Another driver already has this licence number.',
    });
    expect(await prisma.user.count({ where: { phone: '0933000009' } })).toBe(0);

    await staff(p.conductor, ROLE.CONDUCTOR);
    await staff(p.sales, ROLE.SALES);
    await staff(p.admin2, ROLE.COMPANY_ADMIN);
  });

  it("lists a company admin's own staff only, with search and role filter", async () => {
    const list = await s.users.listStaff(company3Admin, query());
    expect(list.data.map((u) => u.phone).sort()).toEqual(
      ['0933000000', p.driver, p.conductor, p.sales, p.admin2].sort(),
    );
    expect(list.data.find((u) => u.phone === p.driver)).toMatchObject({
      role: 'DRIVER',
      status: 'ACTIVE',
      dutyStatus: 'ACTIVE',
    });
    expect(list.data.find((u) => u.phone === p.sales)).toMatchObject({
      dutyStatus: null,
      status: 'ACTIVE',
    });
    expect(JSON.stringify(list)).not.toMatch(
      /"password"|passwordHistory|fanNumber/,
    );

    const phones = async (over: Partial<StaffListQueryDto>) =>
      (await s.users.listStaff(company3Admin, query(over))).data.map(
        (u) => u.phone,
      );
    expect(await phones({ search: '933000003' })).toEqual([p.sales]);
    expect(await phones({ search: `${p.conductor}@C3.TEST` })).toEqual([
      p.conductor,
    ]);
    expect(await phones({ search: 'F01 crew' })).toEqual([p.driver]);
    expect(await phones({ role: ROLE.CONDUCTOR })).toEqual([p.conductor]);
    // Another company's staff are never listed.
    expect(await phones({ search: '0911000002' })).toEqual([]);
  });

  it("lists a super admin's platform super admins only, all without a company", async () => {
    const list = await s.users.listStaff(superAdmin, query({ limit: 100 }));
    expect(list.data.length).toBeGreaterThan(0);
    expect(list.data.some((u) => u.id === ids.admin)).toBe(true);
    expect(list.data.every((u) => u.role === 'SUPER_ADMIN')).toBe(true);
    const rows = await prisma.user.findMany({
      where: { id: { in: list.data.map((u) => u.id) } },
      select: { companyId: true },
    });
    expect(rows.every((r) => r.companyId === null)).toBe(true);
  });

  it('detail: licence for a driver, who added them; out of reach is a 404', async () => {
    const driverId = await userId(p.driver);
    const detail = await s.users.staffDetail(company3Admin, driverId);
    expect(detail).toMatchObject({
      role: 'DRIVER',
      status: 'ACTIVE',
      enable2FA: true,
      company: { id: company3, name: 'Abay Bus' },
      createdBy: {
        firstName: 'Hiwot',
        lastName: 'Admin',
        role: 'COMPANY_ADMIN',
      },
      driverLicense: { licenseNumber: 'ETH-DL-900001', status: 'ACTIVE' },
      assignedBus: null,
    });
    expect(JSON.stringify(detail)).not.toMatch(
      /"password"|passwordHistory|fanNumber/,
    );
    expect(
      await errorOf(() => s.users.staffDetail(companyAdmin, driverId)),
    ).toEqual({
      error: 'NotFoundException',
      status: 404,
      message: 'User with id = <uuid> not found.',
    });
  });

  it('account status: off ends sessions; unchanged is 409; a note alone is recorded; never your own', async () => {
    const id = await userId(p.sales);
    redis.store.set(`auth:refreshToken:user:${id}`, 'r');
    const epoch = epochOf(id);
    const off = await s.users.setStaffStatus(
      company3Admin,
      id,
      false,
      'Left the company.',
    );
    expect(off).toMatchObject({ enabled: false, status: 'INACTIVE' });
    expect(redis.store.has(`auth:refreshToken:user:${id}`)).toBe(false);
    expect(epochOf(id)).toBe(epoch + 1);
    expect(
      await errorOf(() => s.users.setStaffStatus(company3Admin, id, false)),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'The account is already Inactive.',
    });
    await s.users.setStaffStatus(company3Admin, id, false, 'Contract ended.');
    expect(
      await errorOf(() =>
        s.users.setStaffStatus(company3Admin, company3Admin.userId, false),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'You cannot change the status of your own account.',
    });
    expect(
      await errorOf(() => s.users.setStaffStatus(companyAdmin, id, true)),
    ).toMatchObject({ status: 404 });

    const audit = await prisma.auditLog.findMany({
      where: { entityId: id, action: 'user.status_changed' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { details: true, actorId: true, companyId: true },
    });
    expect(audit).toEqual([
      {
        details: {
          enabled: false,
          previousEnabled: true,
          note: 'Left the company.',
        },
        actorId: company3Admin.userId,
        companyId: company3,
      },
      {
        details: {
          enabled: false,
          previousEnabled: false,
          note: 'Contract ended.',
        },
        actorId: company3Admin.userId,
        companyId: company3,
      },
    ]);
    expect(
      (
        await s.users.listStaff(company3Admin, query({ status: 'INACTIVE' }))
      ).data.map((u) => u.phone),
    ).toEqual([p.sales]);
  });

  it('duty status: drivers only; on leave and suspended show in the list and cards', async () => {
    const driverId = await userId(p.driver);
    const conductorId = await userId(p.conductor);
    expect(
      await errorOf(() =>
        s.users.setDutyStatus(company3Admin, conductorId, DriverStatus.ON_LIVE),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'Only a driver has a duty status.',
    });
    const leave = await s.users.setDutyStatus(
      company3Admin,
      driverId,
      DriverStatus.ON_LIVE,
      'Annual leave.',
    );
    expect(leave).toMatchObject({
      status: 'ON_LEAVE',
      dutyStatus: 'ON_LIVE',
      enabled: true,
    });
    expect(
      await errorOf(() =>
        s.users.setDutyStatus(company3Admin, driverId, DriverStatus.ON_LIVE),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'The driver is already On Leave.',
    });
    expect(
      (
        await s.users.listStaff(company3Admin, query({ status: 'ON_LEAVE' }))
      ).data.map((u) => u.phone),
    ).toEqual([p.driver]);

    const stats = await s.users.staffStats(company3Admin);
    expect(stats).toEqual({
      total: 5,
      active: 3,
      inactive: 1,
      onLeave: 1,
      suspended: 0,
      byRole: { COMPANY_ADMIN: 2, DRIVER: 1, CONDUCTOR: 1, SALES: 1 },
    });

    await s.users.setDutyStatus(
      company3Admin,
      driverId,
      DriverStatus.SUSPENDED,
    );
    const history = await s.users.staffStatusHistory(company3Admin, driverId);
    expect(
      history.map((e) => ({ ...e, id: undefined, at: undefined })),
    ).toEqual([
      {
        kind: 'duty',
        actor: {
          id: company3Admin.userId,
          firstName: 'Hiwot',
          lastName: 'Admin',
          role: 'COMPANY_ADMIN',
        },
        status: 'SUSPENDED',
        previousStatus: 'ON_LIVE',
        note: null,
      },
      {
        kind: 'duty',
        actor: {
          id: company3Admin.userId,
          firstName: 'Hiwot',
          lastName: 'Admin',
          role: 'COMPANY_ADMIN',
        },
        status: 'ON_LIVE',
        previousStatus: 'ACTIVE',
        note: 'Annual leave.',
      },
      {
        kind: 'created',
        actor: {
          id: company3Admin.userId,
          firstName: 'Hiwot',
          lastName: 'Admin',
          role: 'COMPANY_ADMIN',
        },
        note: null,
      },
    ]);
  });

  it('licence edit: drivers only, audited by field, a taken number is a 409', async () => {
    const driverId = await userId(p.driver);
    const updated = await s.users.updateDriverLicense(
      company3Admin,
      driverId,
      licence({ licenseClass: 'Public 2', expiresOn: new Date('2029-01-13') }),
    );
    expect(updated.driverLicense).toMatchObject({ licenseClass: 'Public 2' });
    expect(
      (
        await prisma.auditLog.findFirstOrThrow({
          where: { entityId: driverId, action: 'user.license_updated' },
        })
      ).details,
    ).toEqual({ fields: ['licenseClass', 'expiresOn'] });

    await prisma.driver.create({
      data: {
        userId: ids.sales3,
        companyId: ids.company2,
        licenseNumber: 'ETH-DL-TAKEN',
        drivingLicensIssuedOn: new Date('2020-01-01'),
        drivingLicenseExpresOn: new Date('2030-01-01'),
        createdById: ids.admin,
      },
    });
    expect(
      await errorOf(() =>
        s.users.updateDriverLicense(
          company3Admin,
          driverId,
          licence({ licenseNumber: 'ETH-DL-TAKEN' }),
        ),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'Another driver already has this licence number.',
    });
    const conductorId = await userId(p.conductor);
    expect(
      await errorOf(() =>
        s.users.updateDriverLicense(company3Admin, conductorId, licence()),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: 'Only a driver has licence details.',
    });
  });

  it("edit: another user's phone number is a 400, not a 500; your own number is fine", async () => {
    const conductorId = await userId(p.conductor);
    expect(
      await errorOf(() =>
        s.users.updateateUser({
          actor: company3Admin,
          id: conductorId,
          data: updateDto({ firstName: 'Renamed', phone: p.driver }),
        }),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message: `User with phone number ${p.driver} already exist.`,
    });
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: conductorId },
        select: { firstName: true, phone: true },
      }),
    ).toEqual({ firstName: 'F02', phone: p.conductor });

    await s.users.updateateUser({
      actor: company3Admin,
      id: conductorId,
      data: updateDto({ firstName: 'Renamed', phone: p.conductor }),
    });
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: conductorId } }))
        .firstName,
    ).toBe('Renamed');
  });

  it('only super admins and company admins use the users pages', async () => {
    expect(
      await errorOf(() =>
        s.users.listStaff(
          {
            userId: ids.sales1,
            role: 'SALES',
            realm: 'TRANSPORT_COMPANY',
            companyId: ids.company1,
          },
          query(),
        ),
      ),
    ).toEqual({
      error: 'ForbiddenException',
      status: 403,
      message: 'You are not allowed to view users.',
    });
  });
});
