/**
 * Migration tests for the Phase C constraints (TRIP_SEAT_INVENTORY_REMEDIATION_PLAN.md
 * §10.4, M1 and M2; PRISMA_MIGRATION_PLAN.md step 7):
 *   K1 CHK_trip_seats_status_owner: HELD/BOOKED seats have a booking, free seats do not.
 *   K2 UQ_bookings_orderNumber: an order number belongs to at most one booking.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Rows are inserted with `session_replication_role = replica`, which skips
 * foreign-key triggers (so no companies, buses or routes are needed) but still
 * enforces CHECK constraints and unique indexes. The failure and recovery tests run
 * the real `prisma migrate deploy` / `migrate resolve` on a temporary migrations
 * folder, because Prisma runs a migration statement by statement.
 */
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { resolve } from 'path';
import { Client } from 'pg';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

const MIGRATION = '20261217120000_phase_c_seat_owner_and_order_number';
const prismaDir = resolve(__dirname, '..', 'prisma');
const rollbackSql = readFileSync(
  resolve(prismaDir, 'rollbacks', `${MIGRATION}.down.sql`),
  'utf8',
);

let db: Client;

const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

async function pgErrorCode(sql: string, params: unknown[] = []) {
  try {
    await db.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? 'unknown';
  }
}

async function constraintsPresent() {
  const { rows } = await db.query<{ name: string }>(
    `SELECT conname AS name FROM pg_constraint WHERE conname = 'CHK_trip_seats_status_owner'
     UNION ALL
     SELECT indexname FROM pg_indexes WHERE indexname = 'UQ_bookings_orderNumber'`,
  );
  return rows.map((row) => row.name).sort();
}

const tripId = randomUUID();

/**
 * Whether bookings have the F26 "bookingReference" column (required there): true
 * with every migration applied, false in the tests that stop at Phase C.
 */
let withReference = true;

function bookingInsert(id: string, orderNumber: string | null) {
  return withReference
    ? {
        sql: `INSERT INTO bookings (id, "tripId", "orderNumber", status, "bookingType", fare, "platformFee", "totalAmount", "bookingReference")
              VALUES ($1, $2, $3, 'pending', 'self', 0, 0, 0, $4)`,
        params: [id, tripId, orderNumber, `BT-${id.slice(0, 8)}`],
      }
    : {
        sql: `INSERT INTO bookings (id, "tripId", "orderNumber", status, "bookingType", fare, "platformFee", "totalAmount")
              VALUES ($1, $2, $3, 'pending', 'self', 0, 0, 0)`,
        params: [id, tripId, orderNumber],
      };
}

async function insertBooking(orderNumber: string | null = null) {
  const id = randomUUID();
  const { sql, params } = bookingInsert(id, orderNumber);
  await db.query(sql, params);
  return id;
}

function seatInsert(status: string, bookingId: string | null) {
  return pgErrorCode(
    `INSERT INTO trip_seats (id, "tripId", "seatNumber", status, "bookingId")
     VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), tripId, randomUUID().slice(0, 8), status, bookingId],
  );
}

beforeAll(async () => {
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query(`SET session_replication_role = replica`);
}, 120000);

afterAll(async () => {
  await db?.end();
});

describe('Phase C constraints after migrate deploy', () => {
  it('both constraints exist', async () => {
    expect(await constraintsPresent()).toEqual([
      'CHK_trip_seats_status_owner',
      'UQ_bookings_orderNumber',
    ]);
  });

  it('M1: a HELD or BOOKED seat needs a booking; a free seat must have none', async () => {
    const booking = await insertBooking();

    expect(await seatInsert('HELD', null)).toBe(CHECK_VIOLATION);
    expect(await seatInsert('BOOKED', null)).toBe(CHECK_VIOLATION);
    expect(await seatInsert('AVAILABLE', booking)).toBe(CHECK_VIOLATION);
    expect(await seatInsert('BLOCKED', booking)).toBe(CHECK_VIOLATION);

    expect(await seatInsert('HELD', booking)).toBeNull();
    expect(await seatInsert('BOOKED', booking)).toBeNull();
    expect(await seatInsert('AVAILABLE', null)).toBeNull();
    expect(await seatInsert('BLOCKED', null)).toBeNull();
  });

  it('M1: releasing a seat must clear its owner in the same statement', async () => {
    const booking = await insertBooking();
    const seatId = randomUUID();
    await db.query(
      `INSERT INTO trip_seats (id, "tripId", "seatNumber", status, "bookingId")
       VALUES ($1, $2, 'R1', 'HELD', $3)`,
      [seatId, tripId, booking],
    );

    expect(
      await pgErrorCode(
        `UPDATE trip_seats SET status = 'AVAILABLE' WHERE id = $1`,
        [seatId],
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await pgErrorCode(
        `UPDATE trip_seats SET status = 'AVAILABLE', "bookingId" = NULL WHERE id = $1`,
        [seatId],
      ),
    ).toBeNull();
  });

  it('M1: a booking that still owns a held seat cannot be deleted', async () => {
    const booking = await insertBooking();
    await db.query(
      `INSERT INTO trip_seats (id, "tripId", "seatNumber", status, "bookingId")
       VALUES ($1, $2, 'D1', 'HELD', $3)`,
      [randomUUID(), tripId, booking],
    );

    // Foreign-key actions (ON DELETE SET NULL) only run with triggers enabled.
    await db.query(`SET session_replication_role = origin`);
    try {
      expect(
        await pgErrorCode(`DELETE FROM bookings WHERE id = $1`, [booking]),
      ).toBe(CHECK_VIOLATION);
    } finally {
      await db.query(`SET session_replication_role = replica`);
    }
  });

  it('M2: an order number belongs to at most one booking; many bookings may have none', async () => {
    await insertBooking('ORD-K2');
    const duplicate = bookingInsert(randomUUID(), 'ORD-K2');
    expect(await pgErrorCode(duplicate.sql, duplicate.params)).toBe(
      UNIQUE_VIOLATION,
    );

    await insertBooking(null);
    await insertBooking(null);
  });
});

/** A throwaway migrations folder plus a Prisma config that points at it. */
function createMigrationsDir(migrations: string[]) {
  const dir = mkdtempSync(resolve(tmpdir(), 'phase-c-'));
  for (const name of [...migrations, 'migration_lock.toml']) {
    cpSync(
      resolve(prismaDir, 'migrations', name),
      resolve(dir, 'migrations', name),
      {
        recursive: true,
      },
    );
  }
  const slash = (p: string) => p.replace(/\\/g, '/');
  // A plain object: 'prisma/config' cannot be resolved from outside the project.
  writeFileSync(
    resolve(dir, 'prisma.config.ts'),
    `export default {
  schema: '${slash(resolve(prismaDir, 'schema.prisma'))}',
  migrations: { path: '${slash(resolve(dir, 'migrations'))}' },
  datasource: { url: process.env.DIRECT_DB_URL },
};
`,
  );
  return dir;
}

/** Runs the Prisma CLI against the test database; returns its error output or null. */
function prisma(dir: string, args: string[]): string | null {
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

async function migrationState() {
  const { rows } = await db.query<{ state: string }>(
    `SELECT CASE WHEN finished_at IS NOT NULL THEN 'applied'
                 WHEN rolled_back_at IS NOT NULL THEN 'rolled back'
                 ELSE 'failed' END AS state
     FROM _prisma_migrations WHERE migration_name = $1
     ORDER BY started_at`,
    [MIGRATION],
  );
  return rows.map((row) => row.state);
}

describe('Phase C migration on data that breaks the rules (prisma migrate deploy)', () => {
  let dir: string;

  beforeAll(async () => {
    withReference = false;
    await db.query('DROP SCHEMA public CASCADE');
    await db.query('CREATE SCHEMA public');
    // 0_init only, as production is today.
    dir = createMigrationsDir(['0_init']);
    expect(prisma(dir, ['migrate', 'deploy'])).toBeNull();
    await db.query(`SET session_replication_role = replica`);
    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
  }, 120000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('a duplicate order number stops it with a message naming K2; nothing is added', async () => {
    await insertBooking('ORD-DUP');
    await insertBooking('ORD-DUP');

    const failure = prisma(dir, ['migrate', 'deploy']);
    expect(failure).toContain('P3018');
    expect(failure).toContain('Phase C (K2): 1 order number(s)');
    expect(await constraintsPresent()).toEqual([]);
    expect(await migrationState()).toEqual(['failed']);
    // Later deploys are blocked until the failure is resolved.
    expect(prisma(dir, ['migrate', 'deploy'])).toContain('P3009');
  }, 120000);

  it('a pre-fix hold without an owner stops it with a message naming K1', async () => {
    expect(
      prisma(dir, ['migrate', 'resolve', '--rolled-back', MIGRATION]),
    ).toBeNull();
    await db.query(
      `UPDATE bookings SET "orderNumber" = NULL WHERE id IN (
         SELECT id FROM bookings WHERE "orderNumber" = 'ORD-DUP' ORDER BY id LIMIT 1)`,
    );
    await seatInsert('HELD', null);

    const failure = prisma(dir, ['migrate', 'deploy']);
    expect(failure).toContain('P3018');
    expect(failure).toContain(
      'Phase C (K1): 1 HELD/BOOKED seat(s) without a booking',
    );
    expect(await constraintsPresent()).toEqual([]);
  }, 120000);

  it('after the repair and migrate resolve it applies, and the rollback script removes it', async () => {
    await db.query(
      `DELETE FROM trip_seats WHERE status = 'HELD' AND "bookingId" IS NULL`,
    );
    expect(
      prisma(dir, ['migrate', 'resolve', '--rolled-back', MIGRATION]),
    ).toBeNull();

    expect(prisma(dir, ['migrate', 'deploy'])).toBeNull();
    expect(await constraintsPresent()).toHaveLength(2);
    expect(await migrationState()).toEqual([
      'rolled back',
      'rolled back',
      'applied',
    ]);

    expect(await pgErrorCode(rollbackSql)).toBeNull();
    expect(await constraintsPresent()).toEqual([]);
    // The rules are gone: a pre-fix style hold is accepted again.
    expect(await seatInsert('HELD', null)).toBeNull();
  }, 120000);
});
