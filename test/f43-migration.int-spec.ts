/**
 * Migration test for F43 (20261221130000_f43_commission): bookings and their
 * seats record the company commission, the company setting is checked, and the
 * migration refuses to run while a company has a setting the check would
 * reject; the rollback refuses while any booking records a commission.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Runs the real `prisma migrate deploy` on a temporary migrations folder, as
 * f40-migration.int-spec.ts does.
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

const MIGRATION = '20261221130000_f43_commission';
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

  // Every migration before F43.
  dir = mkdtempSync(resolve(tmpdir(), 'f43-'));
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

async function columns() {
  const { rows } = await db.query<{ name: string }>(
    `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
     WHERE column_name IN ('commissionType', 'commissionRate', 'commissionAmount')
       AND table_name IN ('bookings', 'booking_passengers')
     ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

const company = randomUUID();
const booking = randomUUID();

describe('F43 migration (prisma migrate deploy)', () => {
  it('refuses while a company has a percentage over 100; then adds the columns and checks', async () => {
    await db.query(
      `INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city, "createdAt", "commissionType", "commissionValue")
       VALUES ($1, 'LIC-F43', 'F43 Bus', '0978004399', 'Addis Ababa', 'Addis Ababa', NOW(), 'percentage', 150)`,
      [company],
    );
    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toContain(
      'F43: 1 transport compan(y/ies) have a negative commission or a percentage over 100.',
    );
    expect(await columns()).toEqual([]);

    await db.query(`UPDATE transport_companies SET "commissionValue" = 7.5`);
    expect(
      prisma(['migrate', 'resolve', '--rolled-back', MIGRATION]),
    ).toBeNull();
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await columns()).toEqual([
      'booking_passengers.commissionAmount',
      'bookings.commissionAmount',
      'bookings.commissionRate',
      'bookings.commissionType',
    ]);

    expect(
      await pgError(
        `UPDATE transport_companies SET "commissionValue" = 100.01`,
      ),
    ).toContain('CHK_transport_companies_commission');
    expect(
      await pgError(
        `UPDATE transport_companies SET "commissionType" = 'fixed', "commissionValue" = -1`,
      ),
    ).toContain('CHK_transport_companies_commission');
    // a fixed amount may be over 100 ETB
    expect(
      await pgError(
        `UPDATE transport_companies SET "commissionType" = 'fixed', "commissionValue" = 250`,
      ),
    ).toBeNull();

    await db.query(`SET session_replication_role = replica`);
    await db.query(
      `INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount", "bookingReference")
       VALUES ($1, $2, 'confirmed', 'self', 500, 0, 500, 'BT-MIGRATE5')`,
      [booking, randomUUID()],
    );
    await db.query(`SET session_replication_role = origin`);
    // the type and the rate go together, with an amount; nothing negative
    for (const set of [
      `"commissionType" = 'percentage', "commissionAmount" = 37.5`,
      `"commissionType" = 'percentage', "commissionRate" = 7.5`,
      `"commissionAmount" = -1`,
    ]) {
      expect(
        await pgError(`UPDATE bookings SET ${set} WHERE id = '${booking}'`),
      ).toContain('CHK_bookings_commission');
    }
    expect(
      await pgError(
        `UPDATE bookings SET "commissionType" = 'percentage', "commissionRate" = 7.5, "commissionAmount" = 37.5 WHERE id = '${booking}'`,
      ),
    ).toBeNull();
    // a cash sale: no type or rate, amount 0
    expect(
      await pgError(
        `UPDATE bookings SET "commissionType" = NULL, "commissionRate" = NULL, "commissionAmount" = 0 WHERE id = '${booking}'`,
      ),
    ).toBeNull();
  }, 240000);

  it('the rollback refuses while a booking records a commission, then removes the columns and checks', async () => {
    expect(await pgError(rollbackSql)).toContain(
      'F43 rollback: 1 booking(s) record a commission that would be lost.',
    );
    expect(await columns()).toHaveLength(4);

    await db.query(`UPDATE bookings SET "commissionAmount" = NULL`);
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await columns()).toEqual([]);
    expect(
      await pgError(
        `UPDATE transport_companies SET "commissionValue" = 500, "commissionType" = 'percentage'`,
      ),
    ).toBeNull();
  });
});
