/**
 * Migration test for F36 (20261220120000_f36_timestamptz): every `timestamp`
 * column becomes `timestamptz`. UTC values keep their instant; trip departure
 * and arrival times, typed in Ethiopian time, become 3 hours earlier. The
 * migration refuses to run twice; the rollback restores the old values.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Runs the real `prisma migrate deploy` on a temporary migrations folder, as
 * f31-migration.int-spec.ts does. Rows are inserted with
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

const MIGRATION = '20261220120000_f36_timestamptz';
const prismaDir = resolve(__dirname, '..', 'prisma');
const migrationSql = readFileSync(
  resolve(prismaDir, 'migrations', MIGRATION, 'migration.sql'),
  'utf8',
);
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

/** The number of `timestamp without time zone` columns left. */
async function plainTimestamps() {
  const { rows } = await db.query<{ n: string }>(
    `SELECT count(*) AS n FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'`,
  );
  return Number(rows[0].n);
}

/** The stored values, as UTC text whatever the column type. */
async function values() {
  const { rows } = await db.query<Record<string, string>>(
    `SELECT to_char(t."departureTime" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS departure,
            to_char(t."arrivalTime" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS arrival,
            to_char(t."createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS created,
            to_char(s."expiresAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS "holdExpires"
     FROM trips t JOIN trip_seats s ON s."tripId" = t.id WHERE t.id = $1`,
    [trip],
  );
  return rows[0];
}

const trip = randomUUID();

beforeAll(async () => {
  const url = testDatabaseUrl();
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');
  // the values are read as UTC whatever the session time zone
  await db.query(`SET TIME ZONE 'UTC'`);

  // Every migration before F36.
  dir = mkdtempSync(resolve(tmpdir(), 'f36-'));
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

describe('F36 migration (prisma migrate deploy)', () => {
  it('makes every timestamp a timestamptz: trip times move 3 hours earlier, the rest keep their instant', async () => {
    expect(await plainTimestamps()).toBe(53);
    const ids = Array.from({ length: 8 }, () => randomUUID());
    // the company typed 08:00 and 12:00 (Ethiopian time); stored as UTC text
    await db.query(
      `INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                          "originTerminalId", "destinationCityId", "destinationTerminalId",
                          "baseFare", "currentFare", "departureTime", "arrivalTime", "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 100, 100,
               '2026-04-01 08:00', '2026-04-01 12:00', '2026-03-20 10:15')`,
      [trip, ...ids],
    );
    await db.query(
      `INSERT INTO trip_seats ("tripId", "seatNumber", "expiresAt")
       VALUES ($1, '1', '2026-03-20 10:25')`,
      [trip],
    );

    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await plainTimestamps()).toBe(0);
    expect(await values()).toEqual({
      departure: '2026-04-01 05:00',
      arrival: '2026-04-01 09:00',
      created: '2026-03-20 10:15',
      holdExpires: '2026-03-20 10:25',
    });
  }, 180000);

  it('refuses to run a second time (the trips would move twice)', async () => {
    expect(await pgError(migrationSql)).toContain(
      'F36: 0 of the 53 columns are still timestamp without time zone.',
    );
    expect(await values()).toMatchObject({ departure: '2026-04-01 05:00' });
  });

  it('the rollback restores the old types and values, and refuses to run twice', async () => {
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await plainTimestamps()).toBe(53);
    expect(await values()).toEqual({
      departure: '2026-04-01 08:00',
      arrival: '2026-04-01 12:00',
      created: '2026-03-20 10:15',
      holdExpires: '2026-03-20 10:25',
    });
    expect(await pgError(rollbackSql)).toContain(
      'F36 rollback: only 0 of the 53 columns are timestamptz.',
    );
  });
});
