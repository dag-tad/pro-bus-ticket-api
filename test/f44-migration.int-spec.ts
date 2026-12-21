/**
 * Migration test for F44 (20261221140000_f44_notifications): the notifications
 * and broadcasts tables and their checks; the rollback refuses while a message
 * is still waiting to be sent.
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

const MIGRATION = '20261221140000_f44_notifications';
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

  // Every migration before F44.
  dir = mkdtempSync(resolve(tmpdir(), 'f44-'));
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

async function tables() {
  const { rows } = await db.query<{ t: string | null; b: string | null }>(
    `SELECT to_regclass('public.notifications')::text AS t, to_regclass('public.broadcasts')::text AS b`,
  );
  return [rows[0].t, rows[0].b].filter(Boolean);
}

const admin = randomUUID();
const insert = (values: string) =>
  pgError(
    `INSERT INTO notifications (kind, phone, message, status, attempts, "nextAttemptAt", "sentAt") VALUES ${values}`,
  );

describe('F44 migration (prisma migrate deploy)', () => {
  it('adds notifications and broadcasts with their checks', async () => {
    expect(await tables()).toEqual([]);
    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await tables()).toEqual(['notifications', 'broadcasts']);

    // a code or password never has its text; other messages always do
    expect(
      await insert(`('code', '0911', NULL, 'sent', 1, NULL, NOW())`),
    ).toBeNull();
    expect(
      await insert(
        `('password', '0911', 'Your password is x', 'sent', 1, NULL, NOW())`,
      ),
    ).toContain('CHK_notifications_message');
    expect(
      await insert(`('booking', '0911', NULL, 'pending', 0, NOW(), NULL)`),
    ).toContain('CHK_notifications_message');
    // pending is due at some time; sent has when; failed has neither
    expect(
      await insert(`('booking', '0911', 'Ticket', 'pending', 0, NOW(), NULL)`),
    ).toBeNull();
    expect(
      await insert(`('booking', '0911', 'Ticket', 'pending', 0, NULL, NULL)`),
    ).toContain('CHK_notifications_state');
    expect(
      await insert(`('booking', '0911', 'Ticket', 'sent', 1, NULL, NULL)`),
    ).toContain('CHK_notifications_state');
    expect(
      await insert(`('booking', '0911', 'Ticket', 'failed', 5, NOW(), NULL)`),
    ).toContain('CHK_notifications_state');
    expect(
      await insert(`('booking', '0911', 'Ticket', 'failed', 5, NULL, NULL)`),
    ).toBeNull();
    expect(
      await pgError(
        `INSERT INTO notifications (kind, phone, message, "nextAttemptAt", "bookingId") VALUES ('booking', '0911', 'x', NOW(), '${randomUUID()}')`,
      ),
    ).toContain('FK_notifications_bookingId');

    // a broadcast reaches someone, says something, and names its trip or company
    await db.query(
      `INSERT INTO users (id, "firstName", "lastName", phone, realm, role) VALUES ($1, 'Ada', 'Admin', '0911004400', 'SYSTEM', 'SUPER_ADMIN')`,
      [admin],
    );
    const broadcast = (
      segment: string,
      extra = '',
      count = 1,
      message = 'Notice',
    ) =>
      pgError(
        `INSERT INTO broadcasts (segment, message, "recipientCount", "createdById"${extra ? ', "tripId"' : ''})
         VALUES ('${segment}', '${message}', ${count}, '${admin}'${extra ? `, '${extra}'` : ''})`,
      );
    expect(await broadcast('all_passengers')).toBeNull();
    expect(await broadcast('all_passengers', '', 0)).toContain(
      'CHK_broadcasts_audience',
    );
    expect(await broadcast('all_passengers', '', 1, '  ')).toContain(
      'CHK_broadcasts_audience',
    );
    expect(await broadcast('trip_passengers')).toContain(
      'CHK_broadcasts_audience',
    );
    expect(await broadcast('company_customers')).toContain(
      'CHK_broadcasts_audience',
    );
    expect(await broadcast('company_staff')).toBeNull();
  }, 180000);

  it('the rollback refuses while a message waits to be sent, then removes the tables', async () => {
    expect(await pgError(rollbackSql)).toContain(
      'F44 rollback: 1 SMS message(s) are still waiting to be sent.',
    );
    expect(await tables()).toHaveLength(2);

    await db.query(`DELETE FROM notifications WHERE status = 'pending'`);
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await tables()).toEqual([]);
    const { rowCount } = await db.query(
      `SELECT 1 FROM pg_type WHERE typname IN ('notifications_kind_enum', 'notifications_status_enum', 'broadcasts_segment_enum')`,
    );
    expect(rowCount).toBe(0);
  });
});
