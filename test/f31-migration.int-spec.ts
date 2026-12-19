/**
 * Migration test for F31 (20261219130000_f31_sales_bookings): bookings record
 * the sales person who made them, and the rollback script refuses to run while
 * a booking does.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *
 * Runs the real `prisma migrate deploy` on a temporary migrations folder, as
 * f30-migration.int-spec.ts does. Rows are inserted with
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

const MIGRATION = '20261219130000_f31_sales_bookings';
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

async function column() {
  const { rows } = await db.query<{ nullable: string }>(
    `SELECT is_nullable AS nullable FROM information_schema.columns
     WHERE table_name = 'bookings' AND column_name = 'createdById'`,
  );
  return rows;
}

const booking = randomUUID();

beforeAll(async () => {
  const url = testDatabaseUrl();
  db = new Client({ connectionString: url });
  await db.connect();
  await db.query('DROP SCHEMA IF EXISTS public CASCADE');
  await db.query('CREATE SCHEMA public');

  // Every migration before F31.
  dir = mkdtempSync(resolve(tmpdir(), 'f31-'));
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

describe('F31 migration (prisma migrate deploy)', () => {
  it('adds bookings.createdById, nullable, with its foreign key', async () => {
    await db.query(
      `INSERT INTO bookings (id, "tripId", status, "bookingType", fare, "platformFee", "totalAmount", "bookingReference")
       VALUES ($1, $2, 'confirmed', 'self', 0, 0, 0, 'BT-MIGRATE3')`,
      [booking, randomUUID()],
    );
    expect(await column()).toEqual([]);

    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await column()).toEqual([{ nullable: 'YES' }]);

    // the sales person must exist (foreign keys are checked with triggers on)
    await db.query(`SET session_replication_role = origin`);
    expect(
      await pgError(
        `UPDATE bookings SET "createdById" = '${randomUUID()}' WHERE id = '${booking}'`,
      ),
    ).toContain('FK_bookings_createdById');
    await db.query(`SET session_replication_role = replica`);
  }, 180000);

  it('the rollback refuses while a booking records its sales person, then removes the column', async () => {
    await db.query(`UPDATE bookings SET "createdById" = $1 WHERE id = $2`, [
      randomUUID(),
      booking,
    ]);
    expect(await pgError(rollbackSql)).toContain(
      'F31 rollback: 1 booking(s) made by sales staff would lose their sales person.',
    );
    expect(await column()).toHaveLength(1);

    await db.query(`UPDATE bookings SET "createdById" = NULL`);
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await column()).toEqual([]);
    const { rows } = await db.query(
      `SELECT indexname FROM pg_indexes WHERE indexname = 'IDX_bookings_createdById_createdAt'`,
    );
    expect(rows).toEqual([]);
  });
});
