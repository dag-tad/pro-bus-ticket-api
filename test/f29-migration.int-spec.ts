/**
 * Migration test for F29 (20261218130000_f29_cancellation_refunds): seats can be
 * marked cancelled with their refund, a refund no longer needs a payment, and the
 * rollback script refuses to run while that data exists.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Runs the real `prisma migrate deploy` on a temporary migrations folder, as
 * f26-migration.int-spec.ts does. Rows are inserted with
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

const MIGRATION = '20261218130000_f29_cancellation_refunds';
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
  const { rows } = await db.query<{ name: string; nullable: string }>(
    `SELECT table_name || '.' || column_name AS name, is_nullable AS nullable
     FROM information_schema.columns
     WHERE (table_name = 'booking_passengers' AND column_name IN ('cancelledAt', 'refundId'))
        OR (table_name = 'refunds' AND column_name = 'paymentId')
     ORDER BY 1`,
  );
  return rows;
}

const ids = { booking: randomUUID(), refund: randomUUID(), seat: randomUUID() };

function insertRefund(paymentId: string | null, id = ids.refund) {
  return db.query(
    `INSERT INTO refunds (id, "refundReference", "paymentId", "bookingId", "requestedById", reason,
                          "originalAmount", "refundAmount")
     VALUES ($1, $2, $3, $4, $5, 'cancellation', 10, 8)`,
    [id, 'RF-' + id.slice(0, 8), paymentId, ids.booking, randomUUID()],
  );
}

beforeAll(async () => {
  const url = testDatabaseUrl();
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');

  // Every migration before F29.
  dir = mkdtempSync(resolve(tmpdir(), 'f29-'));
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

describe('F29 migration (prisma migrate deploy)', () => {
  it('adds the cancelled-seat columns and lets a refund have no payment', async () => {
    await db.query(
      `INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount", "bookingReference")
       VALUES ($1, $2, 'confirmed', 'self', 0, 0, 0, 'BT-MIGRATE9')`,
      [ids.booking, randomUUID()],
    );
    await db.query(
      `INSERT INTO booking_passengers (id, "bookingId", "passengerId", "tripSeatId", "tripId", "seatNumber", "totalAmount")
       VALUES ($1, $2, $3, $4, $5, '1', 10)`,
      [ids.seat, ids.booking, randomUUID(), randomUUID(), randomUUID()],
    );
    expect(
      await pgError(`SELECT "cancelledAt" FROM booking_passengers`),
    ).toContain('does not exist');

    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();

    expect(await columns()).toEqual([
      { name: 'booking_passengers.cancelledAt', nullable: 'YES' },
      { name: 'booking_passengers.refundId', nullable: 'YES' },
      { name: 'refunds.paymentId', nullable: 'YES' },
    ]);
    await insertRefund(null);
    await db.query(
      `UPDATE booking_passengers SET "cancelledAt" = NOW(), "refundId" = $1 WHERE id = $2`,
      [ids.refund, ids.seat],
    );
    // the refund must exist (foreign keys are checked with triggers on)
    await db.query(`SET session_replication_role = origin`);
    expect(
      await pgError(
        `UPDATE booking_passengers SET "refundId" = '${randomUUID()}' WHERE id = '${ids.seat}'`,
      ),
    ).toContain('FK_booking_passengers_refundId');
    await db.query(`SET session_replication_role = replica`);
  }, 180000);

  it('the rollback refuses while a seat is cancelled or a refund has no payment, then removes everything', async () => {
    expect(await pgError(rollbackSql)).toContain(
      'F29 rollback: 1 cancelled seat(s) and 1 refund(s) without a payment would be lost.',
    );
    expect(await columns()).toHaveLength(3);

    await db.query(
      `UPDATE booking_passengers SET "cancelledAt" = NULL, "refundId" = NULL`,
    );
    await db.query(`UPDATE refunds SET "paymentId" = 'payment-1'`);
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await columns()).toEqual([
      { name: 'refunds.paymentId', nullable: 'NO' },
    ]);
    const { rows } = await db.query(
      `SELECT indexname FROM pg_indexes WHERE indexname IN ('IDX_refunds_bookingId', 'IDX_booking_passengers_refundId')`,
    );
    expect(rows).toEqual([]);
  });
});
