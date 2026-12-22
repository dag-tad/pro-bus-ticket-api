/**
 * Migration test for F50 (20261222120000_f50_seat_blocking): the seat block columns and
 * their check; the rollback refuses while a seat is blocked by a company admin.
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

const MIGRATION = '20261222120000_f50_seat_blocking';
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

  // Every migration before F50.
  dir = mkdtempSync(resolve(tmpdir(), 'f50-'));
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
    `SELECT column_name AS name FROM information_schema.columns
     WHERE table_name = 'trip_seats' AND column_name IN ('blockedAt', 'blockedById', 'blockReason')
     ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

const admin = randomUUID();
const company = randomUUID();
const trip = randomUUID();

describe('F50 migration (prisma migrate deploy)', () => {
  it('adds the block columns and their check', async () => {
    expect(await columns()).toEqual([]);
    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await columns()).toEqual([
      'blockReason',
      'blockedAt',
      'blockedById',
    ]);

    await db.query(
      `INSERT INTO users (id, "firstName", "lastName", phone, realm, role) VALUES ($1, 'Ada', 'Admin', '0911005000', 'TRANSPORT_COMPANY', 'COMPANY_ADMIN')`,
      [admin],
    );
    await db.query(`SET session_replication_role = replica`);
    await db.query(
      `INSERT INTO trip_seats ("tripId", "seatNumber", status) VALUES ($1, '1', 'AVAILABLE'), ($1, '2', 'BLOCKED')`,
      [trip],
    );
    await db.query(`SET session_replication_role = origin`);
    void company;
    const update = (seat: string, set: string) =>
      pgError(
        `UPDATE trip_seats SET ${set} WHERE "tripId" = '${trip}' AND "seatNumber" = '${seat}'`,
      );
    // only a BLOCKED seat is blocked by someone, at some time
    expect(
      await update('1', `"blockedAt" = NOW(), "blockedById" = '${admin}'`),
    ).toContain('CHK_trip_seats_block');
    expect(await update('2', `"blockedAt" = NOW()`)).toContain(
      'CHK_trip_seats_block',
    );
    expect(await update('2', `"blockReason" = 'x'`)).toContain(
      'CHK_trip_seats_block',
    );
    expect(
      await update(
        '2',
        `"blockedAt" = NOW(), "blockedById" = '${randomUUID()}'`,
      ),
    ).toContain('FK_trip_seats_blockedById');
    expect(
      await update(
        '2',
        `"blockedAt" = NOW(), "blockedById" = '${admin}', "blockReason" = 'Crew'`,
      ),
    ).toBeNull();
    // a BLOCKED seat without a block is still allowed (F40: not on the bus)
    expect(await update('1', `status = 'BLOCKED'`)).toBeNull();
  }, 240000);

  it('the rollback refuses while a seat is blocked by a company admin, then removes the columns', async () => {
    expect(await pgError(rollbackSql)).toContain(
      'F50 rollback: 1 seat(s) are blocked by a company admin; unblock them first.',
    );
    expect(await columns()).toHaveLength(3);
    await db.query(
      `UPDATE trip_seats SET status = 'AVAILABLE', "blockedAt" = NULL, "blockedById" = NULL, "blockReason" = NULL WHERE "blockedAt" IS NOT NULL`,
    );
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await columns()).toEqual([]);
  });
});
