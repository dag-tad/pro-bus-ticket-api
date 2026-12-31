/**
 * F63: the whole application, wired as it runs. The other suites build their services by
 * hand; this one boots the real AppModule (every module, provider, guard and scheduler)
 * with the production HTTP setup (configureApp) and sends real requests through it.
 * Replaces the generated e2e test, which expected "Hello World!" from GET /.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Redis is the in-memory fake. Nothing leaves the machine: the SMS sender and axios
 * (StarPay) are replaced, and NODE_ENV=test means no env file is loaded.
 */
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { REDIS_CLIENT } from 'src/redis/redis.provider';
import { PrismaService } from 'src/prisma/prisma.service';
import { FakeRedis } from './support/fake-redis';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

jest.mock('src/util/send-message', () => ({
  sendSMS: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: jest.fn(() => Promise.reject(new Error('no network in tests'))),
    isAxiosError: () => false,
  },
}));

let app: INestApplication<App>;
let jwt: JwtService;
const redis = new FakeRedis();

/** An access token as AuthService issues it, sent as the cookie the guards read. */
function cookieFor(claims: {
  role: string;
  realm: string;
  companyId?: string | null;
  passwordSet?: boolean;
}): string {
  const token = jwt.sign(
    {
      sub: randomUUID(),
      companyId: null,
      passwordSet: true,
      ...claims,
      purpose: 'accessToken',
    },
    { expiresIn: '10m' },
  );
  return `access_token=${token}`;
}

beforeAll(async () => {
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  process.env.DB_URL = withoutTls(url);
  process.env.JWT_SECRET = 'app-module-test-access';
  process.env.JWT_REFRESH_SECRET = 'app-module-test-refresh';
  // Read when the providers are built (Jest sets NODE_ENV=test: no env file is loaded).

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(REDIS_CLIENT)
    .useValue(redis)
    .compile();
  app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  // Signed as AuthService signs (several modules register JwtModule; take no copy).
  jwt = new JwtService({ secret: process.env.JWT_SECRET });
}, 180000);

afterAll(async () => {
  await app?.close();
});

describe('F63: the application as wired in AppModule', () => {
  it('boots and answers the health check', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toEqual({ message: 'Pro-Bus-Ticket is running...' });
  });

  it('reads the database through the real Prisma service', async () => {
    const res = await request(app.getHttpServer()).get('/cities').expect(200);
    expect(res.body).toMatchObject({ data: [] });
  });

  it('serves the home discovery routes without a session', async () => {
    const server = app.getHttpServer();
    const routes = await request(server)
      .get('/booking/popular-routes')
      .expect(200);
    expect(routes.body).toEqual({ data: [] });
    const operators = await request(server)
      .get('/booking/operators?limit=2')
      .expect(200);
    expect(operators.body).toEqual({ data: [] });
    await request(server).get('/booking/operators?limit=50').expect(400);
  });

  it('validates input with the global pipe', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({})
      .expect(400);
    expect((res.body as { message?: unknown }).message).toEqual(
      expect.arrayContaining(['phone should not be empty']),
    );
  });

  it('protects routes: no session, pending password, wrong role', async () => {
    const server = app.getHttpServer();
    await request(server).get('/trip/stats').expect(401);

    const admin = {
      role: 'COMPANY_ADMIN',
      realm: 'TRANSPORT_COMPANY',
      companyId: randomUUID(),
    };
    const pending = await request(server)
      .get('/trip/stats')
      .set('Cookie', cookieFor({ ...admin, passwordSet: false }))
      .expect(403);
    expect((pending.body as { message?: unknown }).message).toBe(
      'Change your password first.',
    );

    const passenger = await request(server)
      .get('/trip/stats')
      .set('Cookie', cookieFor({ role: 'PASSANGER', realm: 'PASSANGER' }))
      .expect(403);
    expect((passenger.body as { message?: unknown }).message).toBe(
      "You don't have access to this resource.",
    );

    // the company admin is let through (a new company has no trips)
    await request(server)
      .get('/trip/stats')
      .set('Cookie', cookieFor(admin))
      .expect(200);
  });
});

describe('mobile sessions: Bearer tokens, one session per device', () => {
  const PASSWORD = 'Mobile#1';
  const users = {
    plain: { id: randomUUID(), phone: '0933000001', twoFA: false },
    twofa: { id: randomUUID(), phone: '0933000002', twoFA: true },
  };
  type Tokens = { status: string; accessToken: string; refreshToken: string };

  beforeAll(async () => {
    const prisma = app.get(PrismaService);
    const hash = await bcrypt.hash(PASSWORD, 4);
    for (const [n, u] of Object.values(users).entries()) {
      await prisma.$executeRaw`
        INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                           "fanNumber", realm, role, enabled, "enable2FA", gender, "profilePictureUrl",
                           "companyId", "createdAt", "updatedAt")
        VALUES (${u.id}::uuid, 'Mobile', 'Tester', ${`mobile${n}@example.com`}, ${u.phone},
                ${hash}, ${[hash]}::text[], 'FAN', 'PASSANGER'::users_realm_enum,
                'PASSANGER'::users_role_enum, true, ${u.twoFA}, 'MALE', 'https://img/p.png',
                NULL, now(), now())`;
    }
  });

  const signIn = async (phone: string) => {
    const res = await request(app.getHttpServer())
      .post('/auth/mobile/login')
      .send({ phone, password: PASSWORD })
      .expect(201);
    return res;
  };
  const refresh = (refreshToken: string) =>
    request(app.getHttpServer())
      .post('/auth/refresh-token')
      .set('Authorization', `Bearer ${refreshToken}`);

  it('signs in with the tokens in the body and no cookies', async () => {
    const res = await signIn(users.plain.phone);
    const body = res.body as Tokens;
    expect(body.status).toBe('signed-in');
    expect(typeof body.accessToken).toBe('string');
    expect(typeof body.refreshToken).toBe('string');
    expect(res.headers['set-cookie']).toBeUndefined();

    const me = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${body.accessToken}`)
      .expect(200);
    expect(me.body).toMatchObject({ phone: users.plain.phone });
    // a refresh token is not an access token
    await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${body.refreshToken}`)
      .expect(401);
  });

  it('the web sign-in still answers with cookies only', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ phone: users.plain.phone, password: PASSWORD })
      .expect(201);
    expect(res.body).toEqual({ success: true });
    const cookies = res.headers['set-cookie'] as unknown as string[];
    expect(cookies.map((c) => c.split('=')[0]).sort()).toEqual([
      'access_token',
      'refresh_token',
    ]);
  });

  it('renews with the Bearer refresh token; logout ends only that device', async () => {
    const phone = (await signIn(users.plain.phone)).body as Tokens;
    const tablet = (await signIn(users.plain.phone)).body as Tokens;

    const renewed = (await refresh(phone.refreshToken).expect(201))
      .body as Tokens;
    expect(renewed.refreshToken).not.toBe(phone.refreshToken);
    await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${renewed.accessToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .post('/auth/logout')
      .set('Authorization', `Bearer ${renewed.accessToken}`)
      .expect(201);
    await refresh(renewed.refreshToken).expect(401);
    // the other device is still signed in
    await refresh(tablet.refreshToken).expect(201);
  });

  it('2FA: an OTP token, accepted only to verify the code', async () => {
    const res = await signIn(users.twofa.phone);
    const body = res.body as { status: string; otpToken: string };
    expect(Object.keys(body).sort()).toEqual(['otpToken', 'status']);
    expect(body.status).toBe('code-required');

    await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${body.otpToken}`)
      .expect(401);

    const otp = redis.store.get(`auth:otp:user:${users.twofa.id}`);
    const verified = await request(app.getHttpServer())
      .post('/auth/mobile/verify-otp')
      .set('Authorization', `Bearer ${body.otpToken}`)
      .send({ otp })
      .expect(201);
    const tokens = verified.body as Tokens;
    expect(tokens.status).toBe('signed-in');
    await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${tokens.accessToken}`)
      .expect(200);
  });

  describe('super admins and company admins cannot sign in to the mobile app', () => {
    const admins = {
      company: {
        id: randomUUID(),
        phone: '0933000011',
        role: 'COMPANY_ADMIN',
        twoFA: false,
      },
      superAdmin: {
        id: randomUUID(),
        phone: '0933000012',
        role: 'SUPER_ADMIN',
        twoFA: false,
      },
      company2fa: {
        id: randomUUID(),
        phone: '0933000013',
        role: 'COMPANY_ADMIN',
        twoFA: true,
      },
    };
    const sales = { id: randomUUID(), phone: '0933000014' };
    const companyId = randomUUID();
    const REFUSED =
      'This account uses the Pro-Bus web portal. The mobile app is for passengers, sales people, drivers and conductors.';

    beforeAll(async () => {
      const prisma = app.get(PrismaService);
      const hash = await bcrypt.hash(PASSWORD, 4);
      await prisma.$executeRaw`
        INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                         status, "commissionValue", "createdAt", "updatedAt")
        VALUES (${companyId}::uuid, 'LIC-MOBILE', 'Mobile Test Bus', '0911111111', 'Addis Ababa',
                'Addis Ababa', 'ACTIVE', 7.5, now(), now())`;
      const rows = [
        ...Object.values(admins).map((a) => ({
          ...a,
          realm: a.role === 'SUPER_ADMIN' ? 'SYSTEM' : 'TRANSPORT_COMPANY',
          company: a.role === 'SUPER_ADMIN' ? null : companyId,
        })),
        {
          ...sales,
          role: 'SALES',
          realm: 'TRANSPORT_COMPANY',
          company: companyId,
          twoFA: false,
        },
      ];
      for (const [n, u] of rows.entries()) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                              "fanNumber", realm, role, enabled, "enable2FA", gender, "profilePictureUrl",
                              "companyId", "createdAt", "updatedAt")
           VALUES ($1::uuid, 'Staff', 'Tester', $2, $3, $4, ARRAY[$4]::text[], 'FAN',
                   $5::users_realm_enum, $6::users_role_enum, true, $7, 'MALE', 'https://img/p.png',
                   $8::uuid, now(), now())`,
          u.id,
          `staff${n}@example.com`,
          u.phone,
          hash,
          u.realm,
          u.role,
          u.twoFA,
          u.company,
        );
      }
    });

    it.each([
      ['a company admin', admins.company],
      ['a super admin', admins.superAdmin],
    ])('refuses %s with 403 and no session', async (_label, admin) => {
      const keysBefore = [...redis.store.keys()].filter((k) =>
        k.includes(admin.id),
      );
      const res = await request(app.getHttpServer())
        .post('/auth/mobile/login')
        .send({ phone: admin.phone, password: PASSWORD })
        .expect(403);
      expect((res.body as { message?: unknown }).message).toBe(REFUSED);
      expect(res.body).not.toHaveProperty('accessToken');
      expect(res.headers['set-cookie']).toBeUndefined();
      // no session or login code was stored for the account
      const keysAfter = [...redis.store.keys()].filter((k) =>
        k.includes(admin.id),
      );
      expect(keysAfter).toEqual(keysBefore);
    });

    it('refuses a company admin with 2FA before any code is sent', async () => {
      await request(app.getHttpServer())
        .post('/auth/mobile/login')
        .send({ phone: admins.company2fa.phone, password: PASSWORD })
        .expect(403);
      expect(
        redis.store.get(`auth:otp:user:${admins.company2fa.id}`),
      ).toBeUndefined();
    });

    it('a code from the web sign-in cannot open a mobile session', async () => {
      const web = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ phone: admins.company2fa.phone, password: PASSWORD })
        .expect(201);
      const cookie = (web.headers['set-cookie'] as unknown as string[]).find(
        (c) => c.startsWith('access_token='),
      );
      const otpToken = cookie!.split(';')[0].slice('access_token='.length);
      const otp = redis.store.get(`auth:otp:user:${admins.company2fa.id}`);
      const res = await request(app.getHttpServer())
        .post('/auth/mobile/verify-otp')
        .set('Authorization', `Bearer ${otpToken}`)
        .send({ otp })
        .expect(403);
      expect((res.body as { message?: unknown }).message).toBe(REFUSED);
    });

    it('company admins still sign in on the web; sales staff still sign in on mobile', async () => {
      await request(app.getHttpServer())
        .post('/auth/login')
        .send({ phone: admins.company.phone, password: PASSWORD })
        .expect(201);
      // Sales people always get the SMS code (two-step.ts), though enable2FA is off.
      const res = await request(app.getHttpServer())
        .post('/auth/mobile/login')
        .send({ phone: sales.phone, password: PASSWORD })
        .expect(201);
      const body = res.body as { status: string; otpToken: string };
      expect(body.status).toBe('code-required');
      const otp = redis.store.get(`auth:otp:user:${sales.id}`);
      const verified = await request(app.getHttpServer())
        .post('/auth/mobile/verify-otp')
        .set('Authorization', `Bearer ${body.otpToken}`)
        .send({ otp })
        .expect(201);
      expect((verified.body as Tokens).status).toBe('signed-in');
    });

    it('the web sign-in also asks a sales person for the code', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ phone: sales.phone, password: PASSWORD })
        .expect(201);
      // Only the short-lived OTP token, no refresh token until the code is verified.
      const cookies = res.headers['set-cookie'] as unknown as string[];
      expect(cookies.map((c) => c.split('=')[0])).toEqual(['access_token']);
    });

    it('a wrong password is still the ordinary refusal, not the web-portal message', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/mobile/login')
        .send({ phone: admins.superAdmin.phone, password: 'Wrong#123' })
        .expect(401);
      expect((res.body as { message?: unknown }).message).toBe(
        'Invalid phone number or password',
      );
    });
  });

  it('a password change ends every device and returns a new session', async () => {
    const a = (await signIn(users.plain.phone)).body as Tokens;
    const b = (await signIn(users.plain.phone)).body as Tokens;
    const changed = await request(app.getHttpServer())
      .post('/auth/mobile/change-password')
      .set('Authorization', `Bearer ${a.accessToken}`)
      .send({
        currentPassword: PASSWORD,
        newPassword: 'Mobile#2',
        confirmPassword: 'Mobile#2',
      })
      .expect(201);
    const next = changed.body as Tokens & { message: string };
    expect(next.status).toBe('signed-in');
    expect(changed.headers['set-cookie']).toBeUndefined();

    await refresh(a.refreshToken).expect(401);
    await refresh(b.refreshToken).expect(401);
    await refresh(next.refreshToken).expect(201);
  });
});
