/**
 * Migration test for F42 (20261221120000_f42_saved_passengers): saved passengers
 * belong to a user, an ID appears once per account in one spelling, a booked
 * seat may link to one and loses only the link when it is deleted; the rollback
 * script refuses while any saved passenger exists.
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

const MIGRATION = '20261221120000_f42_saved_passengers';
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

  // Every migration before F42.
  dir = mkdtempSync(resolve(tmpdir(), 'f42-'));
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

async function tableExists() {
  const { rows } = await db.query<{ t: string | null }>(
    `SELECT to_regclass('public.saved_passengers')::text AS t`,
  );
  return rows[0].t !== null;
}

async function linkColumnExists() {
  const { rowCount } = await db.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_name = 'booking_passengers' AND column_name = 'savedPassengerId'`,
  );
  return rowCount === 1;
}

const owner = randomUUID();
const otherOwner = randomUUID();
const seat = randomUUID();

async function addUser(id: string, phone: string) {
  await db.query(
    `INSERT INTO users (id, "firstName", "lastName", phone, realm, role)
     VALUES ($1, 'Mig', 'User', $2, 'PROXY_BOOKER', 'PASSANGER')`,
    [id, phone],
  );
}

async function addSaved(
  ownerId: string,
  fullName: string,
  idNumber: string | null,
) {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO saved_passengers ("ownerId", "fullName", "idNumber") VALUES ($1, $2, $3) RETURNING id`,
    [ownerId, fullName, idNumber],
  );
  return rows[0].id;
}

describe('F42 migration (prisma migrate deploy)', () => {
  it('adds saved_passengers and the booking seat link, with their constraints', async () => {
    expect(await tableExists()).toBe(false);
    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    expect(prisma(['migrate', 'deploy'])).toBeNull();
    expect(await tableExists()).toBe(true);
    expect(await linkColumnExists()).toBe(true);

    await addUser(owner, '0978004201');
    await addUser(otherOwner, '0978004202');
    const almaz = await addSaved(owner, 'Almaz', 'ET-1');
    // the same ID once per account; another account may have it; no ID repeats freely
    expect(
      await pgError(
        `INSERT INTO saved_passengers ("ownerId", "fullName", "idNumber") VALUES ('${owner}', 'Again', 'ET-1')`,
      ),
    ).toContain('UQ_saved_passengers_ownerId_idNumber');
    await addSaved(otherOwner, 'Almaz', 'ET-1');
    await addSaved(owner, 'No Id One', null);
    await addSaved(owner, 'No Id Two', null);
    // one spelling per ID, and a name
    expect(
      await pgError(
        `INSERT INTO saved_passengers ("ownerId", "fullName", "idNumber") VALUES ('${owner}', 'Lower', 'et-2')`,
      ),
    ).toContain('CHK_saved_passengers_idNumber');
    expect(
      await pgError(
        `INSERT INTO saved_passengers ("ownerId", "fullName", "idNumber") VALUES ('${owner}', 'Blank', '')`,
      ),
    ).toContain('CHK_saved_passengers_idNumber');
    expect(
      await pgError(
        `INSERT INTO saved_passengers ("ownerId", "fullName") VALUES ('${owner}', '  ')`,
      ),
    ).toContain('CHK_saved_passengers_fullName');
    expect(
      await pgError(
        `INSERT INTO saved_passengers ("ownerId", "fullName") VALUES ('${randomUUID()}', 'Nobody')`,
      ),
    ).toContain('FK_saved_passengers_ownerId');

    // a booked seat links to an entry; deleting the entry clears only the link
    await db.query(`SET session_replication_role = replica`);
    await db.query(
      `INSERT INTO booking_passengers (id, "bookingId", "passengerId", "tripSeatId", "tripId", "seatNumber", "totalAmount", "savedPassengerId")
       VALUES ($1, $2, $2, $2, $2, '1', 500, $3)`,
      [seat, randomUUID(), almaz],
    );
    await db.query(`SET session_replication_role = origin`);
    expect(
      await pgError(
        `UPDATE booking_passengers SET "savedPassengerId" = '${randomUUID()}' WHERE id = '${seat}'`,
      ),
    ).toContain('FK_booking_passengers_savedPassengerId');
    await db.query(`DELETE FROM saved_passengers WHERE id = $1`, [almaz]);
    const { rows } = await db.query(
      `SELECT "savedPassengerId", "seatNumber" FROM booking_passengers WHERE id = $1`,
      [seat],
    );
    expect(rows).toEqual([{ savedPassengerId: null, seatNumber: '1' }]);

    // an account's list goes with the account
    await db.query(`DELETE FROM users WHERE id = $1`, [otherOwner]);
    const { rows: left } = await db.query(
      `SELECT "ownerId", count(*)::int AS n FROM saved_passengers GROUP BY 1`,
    );
    expect(left).toEqual([{ ownerId: owner, n: 2 }]);
  }, 180000);

  it('the rollback refuses while any saved passenger exists, then removes the table and the link', async () => {
    expect(await pgError(rollbackSql)).toContain(
      'F42 rollback: 2 saved passenger(s) would be lost.',
    );
    expect(await tableExists()).toBe(true);

    await db.query(`DELETE FROM saved_passengers`);
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await tableExists()).toBe(false);
    expect(await linkColumnExists()).toBe(false);
  });
});
