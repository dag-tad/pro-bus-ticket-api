/**
 * Migration test for F56 (20261222150000_f56_indexes): the search and lookup indexes.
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

const MIGRATION = '20261222150000_f56_indexes';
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

  // Every migration before F56.
  dir = mkdtempSync(resolve(tmpdir(), 'f56-'));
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

const INDEXES = [
  'IDX_booking_passengers_passengerId',
  'IDX_driver_bus_busId_isActive',
  'IDX_passengers_phoneNumber',
  'IDX_trips_route_departure',
];

async function indexes() {
  const { rows } = await db.query<{ name: string }>(
    `SELECT indexname AS name FROM pg_indexes WHERE indexname = ANY($1) ORDER BY 1`,
    [INDEXES],
  );
  return rows.map((r) => r.name);
}

/** The plan of a query with sequential scans discouraged (the tables are tiny here). */
async function plan(sql: string) {
  await db.query('BEGIN');
  try {
    await db.query('SET LOCAL enable_seqscan = off');
    const { rows } = await db.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`);
    return rows.map((r) => r['QUERY PLAN']).join('\n');
  } finally {
    await db.query('ROLLBACK');
  }
}

describe('F56 migration (prisma migrate deploy)', () => {
  it('adds the search and lookup indexes, which the planner can use', async () => {
    expect(await indexes()).toEqual([]);
    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await indexes()).toEqual(INDEXES);

    const id = randomUUID();
    expect(
      await plan(
        `SELECT id FROM trips WHERE "originCityId" = '${id}' AND "destinationCityId" = '${id}'
           AND "departureTime" BETWEEN now() AND now() + interval '1 day'`,
      ),
    ).toContain('IDX_trips_route_departure');
    expect(
      await plan(
        `SELECT id FROM passengers WHERE "phoneNumber" IN ('0911000000', '+251911000000')`,
      ),
    ).toContain('IDX_passengers_phoneNumber');
    expect(
      await plan(
        `SELECT id FROM booking_passengers WHERE "passengerId" = '${id}'`,
      ),
    ).toContain('IDX_booking_passengers_passengerId');
    expect(
      await plan(
        `SELECT id FROM driver_bus WHERE "busId" = '${id}' AND "isActive"`,
      ),
    ).toContain('IDX_driver_bus_busId_isActive');
  }, 240000);

  it('the rollback drops them', async () => {
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await indexes()).toEqual([]);
  });
});
