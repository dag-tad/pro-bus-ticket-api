/**
 * Migration test for F30 (20261219120000_f30_boarding): seats already paid for
 * get a QR token, the boarding and crew columns are added, and the rollback
 * script refuses to run while boarding or crew data exists.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Runs the real `prisma migrate deploy` on a temporary migrations folder, as
 * f29-migration.int-spec.ts does. Rows are inserted with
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

const MIGRATION = '20261219120000_f30_boarding';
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
    `SELECT table_name || '.' || column_name AS name
     FROM information_schema.columns
     WHERE (table_name = 'booking_passengers' AND column_name IN ('boardingToken', 'boardedById'))
        OR (table_name = 'trips' AND column_name IN ('conductorId', 'completedAt', 'completedById'))
     ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

const trip = randomUUID();
const seats = {
  paid: randomUUID(),
  cancelled: randomUUID(),
  unpaid: randomUUID(),
  completed: randomUUID(),
};

async function insertSeat(
  id: string,
  bookingStatus: string,
  ticketNumber: string | null,
  cancelled = false,
) {
  const booking = randomUUID();
  await db.query(
    `INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount", "bookingReference")
     VALUES ($1, $2, $3, 'self', 0, 0, 0, $4)`,
    [booking, trip, bookingStatus, `BT-${id.slice(0, 8).toUpperCase()}`],
  );
  await db.query(
    `INSERT INTO booking_passengers (id, "bookingId", "passengerId", "tripSeatId", "tripId", "seatNumber",
                                     "totalAmount", "ticketNumber", "cancelledAt")
     VALUES ($1, $2, $3, $4, $5, '1', 10, $6, $7)`,
    [
      id,
      booking,
      randomUUID(),
      randomUUID(),
      trip,
      ticketNumber,
      cancelled ? new Date() : null,
    ],
  );
}

beforeAll(async () => {
  const url = testDatabaseUrl();
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');

  // Every migration before F30.
  dir = mkdtempSync(resolve(tmpdir(), 'f30-'));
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

describe('F30 migration (prisma migrate deploy)', () => {
  it('adds the boarding and crew columns; seats already paid for get a QR token', async () => {
    await insertSeat(seats.paid, 'confirmed', '111111');
    await insertSeat(seats.cancelled, 'confirmed', '222222', true);
    await insertSeat(seats.unpaid, 'pending', null);
    await insertSeat(seats.completed, 'completed', '333333');
    expect(await columns()).toEqual([]);

    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();

    expect(await columns()).toEqual([
      'booking_passengers.boardedById',
      'booking_passengers.boardingToken',
      'trips.completedAt',
      'trips.completedById',
      'trips.conductorId',
    ]);
    const { rows } = await db.query<{ id: string; token: string | null }>(
      `SELECT id, "boardingToken" AS token FROM booking_passengers`,
    );
    const token = new Map(rows.map((r) => [r.id, r.token]));
    expect(token.get(seats.paid)).toMatch(/^[0-9a-f]{64}$/);
    expect(token.get(seats.completed)).toMatch(/^[0-9a-f]{64}$/);
    expect(token.get(seats.paid)).not.toBe(token.get(seats.completed));
    expect(token.get(seats.cancelled)).toBeNull();
    expect(token.get(seats.unpaid)).toBeNull();

    expect(
      await pgError(
        `UPDATE booking_passengers SET "boardingToken" = '${token.get(seats.paid)}' WHERE id = '${seats.completed}'`,
      ),
    ).toContain('UQ_booking_passengers_boardingToken');
  }, 180000);

  it('the rollback refuses while boarding or crew data exists, then removes everything', async () => {
    await db.query(
      `INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                          "originTerminalId", "destinationCityId", "destinationTerminalId",
                          "baseFare", "currentFare", "departureTime", "arrivalTime",
                          "conductorId", "completedAt", "completedById")
       VALUES ($1, $2, $2, $2, $2, $2, $2, $2, $2, 1, 1, NOW(), NOW(), $3, NOW(), $3)`,
      [trip, randomUUID(), randomUUID()],
    );
    await db.query(
      `UPDATE booking_passengers SET "isBoarded" = true, "boardedById" = $1 WHERE id = $2`,
      [randomUUID(), seats.paid],
    );
    expect(await pgError(rollbackSql)).toContain(
      'F30 rollback: 1 conductor assignment(s), 1 boarding record(s) and 1 trip completion(s) would be lost.',
    );
    expect(await columns()).toHaveLength(5);

    await db.query(
      `UPDATE trips SET "conductorId" = NULL, "completedAt" = NULL, "completedById" = NULL`,
    );
    await db.query(`UPDATE booking_passengers SET "boardedById" = NULL`);
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await columns()).toEqual([]);
    const { rows } = await db.query(
      `SELECT indexname FROM pg_indexes
       WHERE indexname IN ('UQ_booking_passengers_boardingToken', 'IDX_trips_conductorId', 'IDX_trips_driverId')`,
    );
    expect(rows).toEqual([]);
  });
});
