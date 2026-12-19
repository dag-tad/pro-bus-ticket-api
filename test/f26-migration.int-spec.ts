/**
 * Migration test for F26 (20261218120000_f26_booking_reference_contact_payments):
 * existing bookings get a unique reference, payments no longer need a method or
 * channel, and the rollback script refuses to run while a payment has none.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Runs the real `prisma migrate deploy` on a temporary migrations folder, as
 * phase-c-constraints.int-spec.ts does. Rows are inserted with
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
import { BOOKING_REFERENCE_PATTERN } from 'src/booking/booking-reference';
import { testDatabaseUrl, withoutTls } from './support/test-db';

const MIGRATION = '20261218120000_f26_booking_reference_contact_payments';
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

async function bookingColumns() {
  const { rows } = await db.query<{ name: string; nullable: string }>(
    `SELECT column_name AS name, is_nullable AS nullable
     FROM information_schema.columns
     WHERE table_name = 'bookings'
       AND column_name IN ('bookingReference', 'contactName', 'contactPhone')
     ORDER BY column_name`,
  );
  return rows;
}

async function paymentColumnsNullable() {
  const { rows } = await db.query<{ name: string; nullable: string }>(
    `SELECT column_name AS name, is_nullable AS nullable
     FROM information_schema.columns
     WHERE table_name = 'payments' AND column_name IN ('paymentMethod', 'paymentChannel')
     ORDER BY column_name`,
  );
  return rows;
}

function insertPayment(method: string | null) {
  return db.query(
    `INSERT INTO payments ("transactionReference", "payerId", "companyId", "paymentMethod",
                           "paymentChannel", amount, "netAmount", "paymentInitiatedAt")
     VALUES ($1, 'payer', 'company', $2, $3, 10, 10, NOW())`,
    [randomUUID(), method, method ? 'web' : null],
  );
}

beforeAll(async () => {
  const url = testDatabaseUrl();
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');

  // Every migration before F26.
  dir = mkdtempSync(resolve(tmpdir(), 'f26-'));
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

describe('F26 migration (prisma migrate deploy)', () => {
  it('existing bookings each get a unique reference; payments no longer need a method or channel', async () => {
    for (let i = 0; i < 50; i++) {
      await db.query(
        `INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount")
         VALUES ($1, $2, 'confirmed', 'self', 0, 0, 0)`,
        [randomUUID(), randomUUID()],
      );
    }
    await insertPayment('telebirr');
    expect(
      await pgError(`SELECT 1 FROM bookings WHERE "bookingReference" IS NULL`),
    ).toContain('does not exist');

    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();

    const { rows } = await db.query<{ ref: string }>(
      `SELECT "bookingReference" AS ref FROM bookings`,
    );
    expect(rows).toHaveLength(50);
    expect(new Set(rows.map((r) => r.ref)).size).toBe(50);
    for (const { ref } of rows) expect(ref).toMatch(BOOKING_REFERENCE_PATTERN);

    expect(await bookingColumns()).toEqual([
      { name: 'bookingReference', nullable: 'NO' },
      { name: 'contactName', nullable: 'YES' },
      { name: 'contactPhone', nullable: 'YES' },
    ]);
    expect(await paymentColumnsNullable()).toEqual([
      { name: 'paymentChannel', nullable: 'YES' },
      { name: 'paymentMethod', nullable: 'YES' },
    ]);

    // the unique index and the required reference
    expect(
      await pgError(
        `UPDATE bookings SET "bookingReference" = (SELECT "bookingReference" FROM bookings LIMIT 1)`,
      ),
    ).toContain('UQ_bookings_bookingReference');
    expect(
      await pgError(
        `INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount")
         VALUES ('${randomUUID()}', '${randomUUID()}', 'pending', 'self', 0, 0, 0)`,
      ),
    ).toContain('null value in column "bookingReference"');
    await insertPayment(null);
  }, 180000);

  it('the rollback refuses while a payment has no method or channel, then removes everything', async () => {
    expect(await pgError(rollbackSql)).toContain(
      'F26 rollback: 1 payment(s) have no method or channel',
    );
    expect(await bookingColumns()).toHaveLength(3);

    await db.query(`DELETE FROM payments WHERE "paymentMethod" IS NULL`);
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await bookingColumns()).toEqual([]);
    expect(await paymentColumnsNullable()).toEqual([
      { name: 'paymentChannel', nullable: 'NO' },
      { name: 'paymentMethod', nullable: 'NO' },
    ]);
    const { rows } = await db.query(
      `SELECT indexname FROM pg_indexes WHERE indexname IN ('UQ_bookings_bookingReference', 'IDX_payments_bookingId')`,
    );
    expect(rows).toEqual([]);
  });
});
