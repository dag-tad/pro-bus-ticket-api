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
import { randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { REDIS_CLIENT } from 'src/redis/redis.provider';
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
    .useValue(new FakeRedis())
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
