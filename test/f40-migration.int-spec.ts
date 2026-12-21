/**
 * Migration test for F40 (20261220130000_f40_trip_changes): bookings record a
 * schedule change and trips who cancelled them and why; the rollback script
 * refuses to run while any of that is recorded.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Runs the real `prisma migrate deploy` on a temporary migrations folder, as
 * f30-migration.int-spec.ts does. Rows are inserted with
 * `session_replication_role = replica`, which skips foreign-key triggers.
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

const MIGRATION = '20261220130000_f40_trip_changes';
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

async function columns() {
  const { rows } = await db.query<{ name: string }>(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
     WHERE (table_name = 'bookings' AND column_name = 'scheduleChangedAt')
        OR (table_name = 'trips' AND column_name IN ('cancelledAt', 'cancelledById', 'cancellationReason'))
     ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

const booking = randomUUID();
const trip = randomUUID();

beforeAll(async () => {
  const url = testDatabaseUrl();
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');

  // Every migration before F40.
  dir = mkdtempSync(resolve(tmpdir(), 'f40-'));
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
  await db.query(`SET session_replication_role = replica`);
}, 180000);

afterAll(async () => {
  await db?.end();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('F40 migration (prisma migrate deploy)', () => {
  it('adds bookings.scheduleChangedAt and the trip cancellation columns, with their foreign key', async () => {
    await db.query(
      `INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount", "bookingReference")
       VALUES ($1, $2, 'confirmed', 'self', 0, 0, 0, 'BT-MIGRATE4')`,
      [booking, trip],
    );
    await db.query(
      `INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                          "originTerminalId", "destinationCityId", "destinationTerminalId",
                          "baseFare", "currentFare", "departureTime", "arrivalTime")
       VALUES ($1, $2, $2, $2, $2, $2, $2, $2, $2, 1, 1, NOW(), NOW())`,
      [trip, randomUUID()],
    );
    expect(await columns()).toEqual([]);

    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await columns()).toEqual([
      'bookings.scheduleChangedAt',
      'trips.cancellationReason',
      'trips.cancelledAt',
      'trips.cancelledById',
    ]);

    // the cancelling user must exist (foreign keys are checked with triggers on)
    await db.query(`SET session_replication_role = origin`);
    expect(
      await pgError(
        `UPDATE trips SET "cancelledById" = '${randomUUID()}' WHERE id = '${trip}'`,
      ),
    ).toContain('FK_trips_cancelledById');
    await db.query(`SET session_replication_role = replica`);
  }, 180000);

  it('the rollback refuses while a schedule change or a company cancellation is recorded, then removes the columns', async () => {
    await db.query(
      `UPDATE bookings SET "scheduleChangedAt" = NOW() WHERE id = $1`,
      [booking],
    );
    await db.query(
      `UPDATE trips SET "cancellationReason" = 'Breakdown' WHERE id = $1`,
      [trip],
    );
    expect(await pgError(rollbackSql)).toContain(
      'F40 rollback: 1 booking(s) with a schedule change and 1 trip(s) cancelled by their company would lose those records.',
    );
    expect(await columns()).toHaveLength(4);

    await db.query(`UPDATE bookings SET "scheduleChangedAt" = NULL`);
    await db.query(`UPDATE trips SET "cancellationReason" = NULL`);
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await columns()).toEqual([]);
  });
});
