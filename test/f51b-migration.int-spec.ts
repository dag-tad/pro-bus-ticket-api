/**
 * Migration test for F51 part 2 (20261223110000_f51_company_links): a trip's route, bus,
 * driver and conductor belong to its company (composite keys); a booking with passengers
 * cannot be deleted. The preflight refuses while a trip breaks the rule.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Runs the real `prisma migrate deploy` on a temporary migrations folder, as
 * f52-migration.int-spec.ts does.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { resolve } from 'path';
import { Client } from 'pg';
import { testDatabaseUrl, withoutTls } from './support/test-db';

const MIGRATION = '20261223110000_f51_company_links';
const prismaDir = resolve(__dirname, '..', 'prisma');
const rollbackSql = readFileSync(
  resolve(prismaDir, 'rollbacks', `${MIGRATION}.down.sql`),
  'utf8',
);

let db: Client;
let dir: string;

/** Runs the Prisma CLI against the test database; returns its error output or null. */
function prisma(args: string[]): string | null {
  try {
    execFileSync(
      'npx',
      ['prisma', ...args, '--config', resolve(dir, 'prisma.config.ts')],
      {
        cwd: resolve(__dirname, '..'),
        env: { ...process.env, DIRECT_DB_URL: withoutTls(testDatabaseUrl()) },
        stdio: 'pipe',
        shell: process.platform === 'win32',
      },
    );
    return null;
  } catch (error) {
    const e = error as { stdout?: Buffer; stderr?: Buffer };
    return `${e.stdout?.toString() ?? ''}${e.stderr?.toString() ?? ''}`;
  }
}

async function pgError(sql: string): Promise<string | null> {
  try {
    await db.query(sql);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

beforeAll(async () => {
  const url = testDatabaseUrl();
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');

  // Every migration before this one.
  dir = mkdtempSync(resolve(tmpdir(), 'f51b-'));
  const earlier = readdirSync(resolve(prismaDir, 'migrations')).filter(
    // the migrations dated before this one (and the lock file)
    (name) => !/^\d/.test(name) || name < MIGRATION,
  );
  for (const name of earlier) {
    cpSync(
      resolve(prismaDir, 'migrations', name),
      resolve(dir, 'migrations', name),
      { recursive: true },
    );
  }
  const slash = (p: string) => p.replace(/\\/g, '/');
  writeFileSync(
    resolve(dir, 'prisma.config.ts'),
    `export default {
  schema: '${slash(resolve(prismaDir, 'schema.prisma'))}',
  migrations: { path: '${slash(resolve(dir, 'migrations'))}' },
  datasource: { url: process.env.DIRECT_DB_URL },
};
`,
  );
  expect(prisma(['migrate', 'deploy'])).toBeNull();
}, 180000);

afterAll(async () => {
  await db?.end();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const companyA = randomUUID();
const companyB = randomUUID();
const busA = randomUUID();
const busB = randomUUID();
const route = randomUUID();
const driver = randomUUID();
const driverUser = randomUUID();
const conductor = randomUUID();
const trip = randomUUID();
const booking = randomUUID();

async function constraints(): Promise<string[]> {
  const { rows } = await db.query<{ conname: string }>(
    `SELECT conname FROM pg_constraint
     WHERE conname LIKE 'FK_trips_%_company' OR conname = 'FK_trips_conductorId'
     ORDER BY conname`,
  );
  return rows.map((r) => r.conname);
}

async function bookingPassengersDeleteRule(): Promise<string> {
  const { rows } = await db.query<{ confdeltype: string }>(
    `SELECT confdeltype FROM pg_constraint WHERE conname = 'FK_89cc361c56db5ac3af384794cc9'`,
  );
  return rows[0].confdeltype; // c = cascade, r = restrict
}

describe('F51 part 2 migration (prisma migrate deploy)', () => {
  it('refuses while a trip uses a bus of another company, then adds the keys', async () => {
    await db.query(
      `INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city, "createdAt") VALUES
         ($1, 'LIC-F51B-A', 'F51 A', '0911005110', 'Oromia', 'Adama', now()),
         ($2, 'LIC-F51B-B', 'F51 B', '0911005111', 'Oromia', 'Adama', now())`,
      [companyA, companyB],
    );
    await db.query(
      `INSERT INTO users (id, "firstName", "lastName", phone, realm, role, "companyId") VALUES
         ($1, 'Dri', 'Ver', '0911005112', 'TRANSPORT_COMPANY', 'DRIVER', $3),
         ($2, 'Con', 'Ductor', '0911005113', 'TRANSPORT_COMPANY', 'CONDUCTOR', $3)`,
      [driverUser, conductor, companyA],
    );
    // Parent rows (models, cities, terminals) are not needed for these rules.
    await db.query('SET session_replication_role = replica');
    await db.query(
      `INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", "createdById") VALUES
         ($1, $3, $4, 'AA-F51A', 'F51A', $5), ($2, $6, $4, 'AA-F51B', 'F51B', $5)`,
      [busA, busB, companyA, randomUUID(), driverUser, companyB],
    );
    await db.query(
      `INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                           "destinationTerminalId", distance)
       VALUES ($1, $2, $3, $3, $3, $3, 100)`,
      [route, companyA, randomUUID()],
    );
    await db.query(
      `INSERT INTO drivers (id, "companyId", "userId", "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn")
       VALUES ($1, $2, $3, $3, now() - interval '1 year', now() + interval '1 year')`,
      [driver, companyA, driverUser],
    );
    await db.query(
      `INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "conductorId", "originCityId",
                          "originTerminalId", "destinationCityId", "destinationTerminalId", "baseFare",
                          "currentFare", "departureTime", "arrivalTime")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7, $7, 100, 100, now() + interval '1 day', now() + interval '2 days')`,
      [trip, companyA, route, busB, driver, conductor, randomUUID()],
    );
    await db.query(
      `INSERT INTO bookings (id, "bookingType", fare, "platformFee", "totalAmount", "tripId", "bookingReference")
       VALUES ($1, 'self', 100, 0, 100, $2, 'BK-F51B')`,
      [booking, trip],
    );
    await db.query(
      `INSERT INTO booking_passengers ("bookingId", "passengerId", "tripSeatId", "seatNumber", "totalAmount", "tripId")
       VALUES ($1, $2, $3, '1', 100, $4)`,
      [booking, randomUUID(), randomUUID(), trip],
    );
    await db.query('SET session_replication_role = origin');

    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toContain(
      'F51: existing rows break the new rules: 1 trip(s) use a bus of another company. Correct them first.',
    );
    expect(await constraints()).toEqual(['FK_trips_conductorId']);

    await db.query('UPDATE trips SET "busId" = $1 WHERE id = $2', [busA, trip]);
    expect(
      prisma(['migrate', 'resolve', '--rolled-back', MIGRATION]),
    ).toBeNull();
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await constraints()).toEqual([
      'FK_trips_bus_company',
      'FK_trips_conductor_company',
      'FK_trips_driver_company',
      'FK_trips_route_company',
    ]);
  }, 240000);

  it('a trip cannot take a bus or conductor of another company', async () => {
    expect(
      await pgError(
        `UPDATE trips SET "busId" = '${busB}' WHERE id = '${trip}'`,
      ),
    ).toContain('FK_trips_bus_company');
    expect(
      await pgError(
        `UPDATE users SET "companyId" = '${companyB}' WHERE id = '${conductor}'`,
      ),
    ).toContain('FK_trips_conductor_company');
    // a trip without a conductor is not checked for one
    expect(
      await pgError(
        `UPDATE trips SET "conductorId" = NULL WHERE id = '${trip}'`,
      ),
    ).toBeNull();
  });

  it('a booking with passengers cannot be deleted', async () => {
    expect(await bookingPassengersDeleteRule()).toBe('r');
    expect(
      await pgError(`DELETE FROM bookings WHERE id = '${booking}'`),
    ).toContain('FK_89cc361c56db5ac3af384794cc9');
  });

  it('the rollback restores the single-column keys and the cascade', async () => {
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await constraints()).toEqual(['FK_trips_conductorId']);
    expect(await bookingPassengersDeleteRule()).toBe('c');
    const { rows } = await db.query(
      `SELECT indexname FROM pg_indexes WHERE indexname LIKE 'UQ\\_%\\_id\\_company'`,
    );
    expect(rows).toEqual([]);
  });
});
