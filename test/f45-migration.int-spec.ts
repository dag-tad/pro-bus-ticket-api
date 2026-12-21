/**
 * Migration test for F45 (20261221150000_f45_ratings): the rating prompt SMS kind, the
 * reply author and hiding columns, and the rating checks; the rollback refuses while a
 * review is hidden or a rating prompt is recorded.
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

const MIGRATION = '20261221150000_f45_ratings';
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

  // Every migration before F45.
  dir = mkdtempSync(resolve(tmpdir(), 'f45-'));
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
     WHERE table_name = 'company_ratings'
       AND column_name IN ('respondedById', 'hiddenAt', 'hiddenById', 'hiddenReason')
     ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

async function kinds() {
  const { rows } = await db.query<{ k: string }>(
    `SELECT unnest(enum_range(NULL::notifications_kind_enum))::text AS k`,
  );
  return rows.map((r) => r.k);
}

const company = randomUUID();
const admin = randomUUID();
const rating = randomUUID();

describe('F45 migration (prisma migrate deploy)', () => {
  it('refuses while a rating is outside 1–5; then adds the columns, the SMS kind and the checks', async () => {
    await db.query(
      `INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city, "createdAt")
       VALUES ($1, 'LIC-F45', 'F45 Bus', '0978004599', 'Addis Ababa', 'Addis Ababa', NOW())`,
      [company],
    );
    await db.query(
      `INSERT INTO users (id, "firstName", "lastName", phone, realm, role) VALUES ($1, 'Ada', 'Admin', '0911004500', 'SYSTEM', 'SUPER_ADMIN')`,
      [admin],
    );
    await db.query(
      `INSERT INTO company_ratings (id, rating, "passengerPhone", "companyId") VALUES ($1, 7, '0978004511', $2)`,
      [rating, company],
    );
    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toContain(
      'F45: 1 company rating(s) are outside 1–5 or have a reply without its time (or the reverse).',
    );
    expect(await columns()).toEqual([]);

    await db.query(`UPDATE company_ratings SET rating = 5`);
    expect(
      prisma(['migrate', 'resolve', '--rolled-back', MIGRATION]),
    ).toBeNull();
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await columns()).toEqual([
      'hiddenAt',
      'hiddenById',
      'hiddenReason',
      'respondedById',
    ]);
    expect(await kinds()).toContain('rating');

    for (const value of [0, 6]) {
      expect(
        await pgError(
          `INSERT INTO company_ratings (rating, "passengerPhone", "companyId") VALUES (${value}, '0911', '${company}')`,
        ),
      ).toContain('CHK_company_ratings_rating');
    }
    const update = (set: string) =>
      pgError(`UPDATE company_ratings SET ${set} WHERE id = '${rating}'`);
    // a reply has its time
    expect(await update(`response = 'Thanks'`)).toContain(
      'CHK_company_ratings_response',
    );
    expect(
      await update(
        `response = 'Thanks', "respondedAt" = NOW(), "respondedById" = '${admin}'`,
      ),
    ).toBeNull();
    // hidden: when, by whom and why, together
    expect(await update(`"hiddenAt" = NOW()`)).toContain(
      'CHK_company_ratings_hidden',
    );
    expect(
      await update(`"hiddenAt" = NOW(), "hiddenById" = '${admin}'`),
    ).toContain('CHK_company_ratings_hidden');
    expect(
      await update(
        `"hiddenById" = '${randomUUID()}', "hiddenAt" = NOW(), "hiddenReason" = 'x'`,
      ),
    ).toContain('FK_company_ratings_hiddenById');
    expect(
      await update(
        `"hiddenAt" = NOW(), "hiddenById" = '${admin}', "hiddenReason" = 'Abusive'`,
      ),
    ).toBeNull();
    // the new kind carries its text
    expect(
      await pgError(
        `INSERT INTO notifications (kind, phone, message, "nextAttemptAt") VALUES ('rating', '0911', 'Rate your trip', NOW())`,
      ),
    ).toBeNull();
  }, 240000);

  it('the rollback refuses while a review is hidden or a prompt is recorded, then removes F45', async () => {
    expect(await pgError(rollbackSql)).toContain(
      'F45 rollback: 1 review(s) are hidden; rolling back would show them again.',
    );
    await db.query(
      `UPDATE company_ratings SET "hiddenAt" = NULL, "hiddenById" = NULL, "hiddenReason" = NULL`,
    );
    expect(await pgError(rollbackSql)).toContain(
      'F45 rollback: 1 rating prompt SMS record(s) exist; delete them first if they may go.',
    );
    expect(await columns()).toHaveLength(4);

    await db.query(`DELETE FROM notifications WHERE kind = 'rating'`);
    await db.query(
      `INSERT INTO notifications (kind, phone, message, status, attempts, "sentAt") VALUES ('booking', '0911', 'Ticket', 'sent', 1, NOW())`,
    );
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await columns()).toEqual([]);
    expect(await kinds()).not.toContain('rating');
    // the reply stays; other messages keep their kind and the check still applies
    const { rows } = await db.query<{ response: string }>(
      `SELECT response FROM company_ratings WHERE id = $1`,
      [rating],
    );
    expect(rows).toEqual([{ response: 'Thanks' }]);
    expect(
      await pgError(
        `INSERT INTO notifications (kind, phone, message, status, attempts) VALUES ('code', '0911', 'x', 'failed', 1)`,
      ),
    ).toContain('CHK_notifications_message');
    expect(
      await pgError(
        `INSERT INTO company_ratings (rating, "passengerPhone", "companyId") VALUES (9, '0911', '${company}')`,
      ),
    ).toBeNull();
  });
});
