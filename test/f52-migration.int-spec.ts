/**
 * Migration test for F52 (20261222140000_f52_one_enabled_policy): one enabled cancellation
 * policy per company; the preflight refuses while a company has two.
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

const MIGRATION = '20261222140000_f52_one_enabled_policy';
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

  // Every migration before F52.
  dir = mkdtempSync(resolve(tmpdir(), 'f52-'));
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

async function hasIndex() {
  const { rows } = await db.query(
    `SELECT 1 FROM pg_indexes WHERE indexname = 'UQ_cancellation_policies_enabled_company'`,
  );
  return rows.length === 1;
}

const company = randomUUID();
const older = randomUUID();
const newer = randomUUID();

describe('F52 migration (prisma migrate deploy)', () => {
  it('refuses while a company has two enabled policies, then adds the index', async () => {
    await db.query(
      `INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city, "createdAt")
       VALUES ($1, 'LIC-F52', 'F52 Bus', '0911005200', 'Oromia', 'Adama', now())`,
      [company],
    );
    await db.query(
      `INSERT INTO cancellation_policies (id, "companyId", enabled, "createdAt") VALUES
         ($1, $3, true, now() - interval '1 day'), ($2, $3, true, now()), (uuid_generate_v4(), $3, false, now())`,
      [older, newer, company],
    );
    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toContain(
      'F52: 1 compan(y/ies) have more than one enabled cancellation policy. Disable all but the newest first.',
    );
    expect(await hasIndex()).toBe(false);

    await db.query(
      `UPDATE cancellation_policies SET enabled = false WHERE id = $1`,
      [older],
    );
    expect(
      prisma(['migrate', 'resolve', '--rolled-back', MIGRATION]),
    ).toBeNull();
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await hasIndex()).toBe(true);
    expect(
      await pgError(
        `UPDATE cancellation_policies SET enabled = true WHERE id = '${older}'`,
      ),
    ).toContain('UQ_cancellation_policies_enabled_company');
    // disabled versions are not limited
    expect(
      await pgError(
        `INSERT INTO cancellation_policies ("companyId", enabled) VALUES ('${company}', false)`,
      ),
    ).toBeNull();
  }, 240000);

  it('the rollback drops the index', async () => {
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await hasIndex()).toBe(false);
  });
});
