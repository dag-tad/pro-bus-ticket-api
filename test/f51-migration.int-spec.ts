/**
 * Migration test for F51 (20261222130000_f51_integrity): the missing foreign keys and
 * checks; the preflight refuses while existing rows break them; the rollback keeps the data.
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

const MIGRATION = '20261222130000_f51_integrity';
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

  // Every migration before F51.
  dir = mkdtempSync(resolve(tmpdir(), 'f51-'));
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

const COLUMNS = [
  ['bookings', 'cancellationPolicyId'],
  ['payments', 'payerId'],
  ['payments', 'companyId'],
  ['refunds', 'paymentId'],
];

async function columnTypes() {
  const { rows } = await db.query<{ name: string; type: string }>(
    `SELECT table_name || '.' || column_name AS name, udt_name AS type
     FROM information_schema.columns
     WHERE (table_name, column_name) IN (${COLUMNS.map(([t, c]) => `('${t}', '${c}')`).join(', ')})
     ORDER BY 1`,
  );
  return Object.fromEntries(rows.map((r) => [r.name, r.type]));
}

async function constraintNames() {
  const { rows } = await db.query<{ name: string }>(
    `SELECT conname AS name FROM pg_constraint
     WHERE conname LIKE 'FK\\_%' AND conname IN ('FK_bookings_cancellationPolicyId', 'FK_payments_payerId',
             'FK_payments_companyId', 'FK_refunds_paymentId')
        OR conname IN ('CHK_bookings_money', 'CHK_booking_passengers_money', 'CHK_payments_money',
             'CHK_refunds_money', 'CHK_trips_money', 'CHK_routes_money',
             'CHK_cancellation_policy_tiers_values', 'CHK_users_company')
     ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

const company = randomUUID();
const payer = randomUUID();
const admin = randomUUID();
const policy = randomUUID();
const tier = randomUUID();
const pay1 = randomUUID();
const pay2 = randomUUID();
const refund = randomUUID();

describe('F51 migration (prisma migrate deploy)', () => {
  it('refuses while existing rows break the new rules, naming each, then applies once they are corrected', async () => {
    await db.query(
      `INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city, "createdAt")
       VALUES ($1, 'LIC-F51', 'F51 Bus', '0911005100', 'Oromia', 'Adama', now())`,
      [company],
    );
    await db.query(
      `INSERT INTO users (id, "firstName", "lastName", phone, realm, role, "companyId") VALUES
         ($1, 'Pay', 'Er', '0911005101', 'PASSANGER', 'PASSANGER', NULL),
         ($2, 'Ada', 'Admin', '0911005102', 'TRANSPORT_COMPANY', 'COMPANY_ADMIN', NULL)`,
      [payer, admin],
    );
    await db.query(
      `INSERT INTO cancellation_policies (id, "companyId") VALUES ($1, $2)`,
      [policy, company],
    );
    await db.query(
      `INSERT INTO cancellation_policy_tiers (id, "hoursBeforeDeparture", "refundPercentage", policy_tier_id)
       VALUES ($1, 2, 150, $2)`,
      [tier, policy],
    );
    await db.query(
      `INSERT INTO payments (id, "transactionReference", "payerId", "companyId", amount, "netAmount", "paymentInitiatedAt") VALUES
         ($1, 'TX-F51-1', 'payer-1', $3, 100, 100, now()),
         ($2, 'TX-F51-2', $4, $5, -5, -5, now())`,
      [pay1, pay2, company, payer, randomUUID()],
    );
    await db.query(`SET session_replication_role = replica`);
    await db.query(
      `INSERT INTO refunds (id, "refundReference", "paymentId", "bookingId", "requestedById", reason,
                            "originalAmount", "refundAmount")
       VALUES ($1, 'RF-F51', 'payment-1', $2, $3, 'cancellation', 10, 20)`,
      [refund, randomUUID(), admin],
    );
    await db.query(`SET session_replication_role = origin`);

    cpSync(
      resolve(prismaDir, 'migrations', MIGRATION),
      resolve(dir, 'migrations', MIGRATION),
      { recursive: true },
    );
    const refusal = prisma(['migrate', 'deploy']);
    expect(refusal).toContain('F51: existing rows break the new rules:');
    for (const problem of [
      '1 payment(s) name a payer who is not a user',
      '1 payment(s) name a company that does not exist',
      '1 refund(s) name a payment that does not exist',
      '1 payment(s) have a negative amount or a refund above the amount',
      '1 refund(s) have a negative amount or refund more than they should',
      '1 cancellation tier(s) have a refund percentage outside 0-100 or negative hours',
      '1 user(s) are a company admin without a company or a super admin with one',
    ]) {
      expect(refusal).toContain(problem);
    }
    expect(refusal).not.toContain('booking(s)');
    expect(await columnTypes()).toEqual({
      'bookings.cancellationPolicyId': 'varchar',
      'payments.companyId': 'varchar',
      'payments.payerId': 'varchar',
      'refunds.paymentId': 'varchar',
    });

    // corrected by hand; an id in capitals is still the same id
    await db.query(`UPDATE payments SET "payerId" = upper($1) WHERE id = $2`, [
      payer,
      pay1,
    ]);
    await db.query(
      `UPDATE payments SET "companyId" = $1, amount = 100, "netAmount" = 100 WHERE id = $2`,
      [company, pay2],
    );
    await db.query(`UPDATE refunds SET "paymentId" = $1, "refundAmount" = 10`, [
      pay1,
    ]);
    await db.query(
      `UPDATE cancellation_policy_tiers SET "refundPercentage" = 80`,
    );
    await db.query(`UPDATE users SET "companyId" = $1 WHERE id = $2`, [
      company,
      admin,
    ]);
    expect(
      prisma(['migrate', 'resolve', '--rolled-back', MIGRATION]),
    ).toBeNull();
    expect(prisma(['migrate', 'deploy'])).toBeNull();

    expect(await columnTypes()).toEqual({
      'bookings.cancellationPolicyId': 'uuid',
      'payments.companyId': 'uuid',
      'payments.payerId': 'uuid',
      'refunds.paymentId': 'uuid',
    });
    expect(await constraintNames()).toHaveLength(12);
    const { rows } = await db.query<{ payerId: string }>(
      `SELECT "payerId" FROM payments WHERE id = $1`,
      [pay1],
    );
    expect(rows[0].payerId).toBe(payer);
  }, 240000);

  it('the database refuses rows that break the rules', async () => {
    const fails = (sql: string, params: unknown[] = []) =>
      db.query(sql, params).then(
        () => null,
        (e: Error) => e.message,
      );
    expect(
      await fails(`UPDATE payments SET "payerId" = $1 WHERE id = $2`, [
        randomUUID(),
        pay1,
      ]),
    ).toContain('FK_payments_payerId');
    expect(
      await fails(`UPDATE payments SET "companyId" = $1 WHERE id = $2`, [
        randomUUID(),
        pay1,
      ]),
    ).toContain('FK_payments_companyId');
    expect(
      await fails(`UPDATE refunds SET "paymentId" = $1`, [randomUUID()]),
    ).toContain('FK_refunds_paymentId');
    expect(await fails(`DELETE FROM users WHERE id = $1`, [payer])).toContain(
      'FK_payments_payerId',
    );
    expect(await fails(`DELETE FROM payments WHERE id = $1`, [pay1])).toContain(
      'FK_refunds_paymentId',
    );
    expect(
      await fails(
        `UPDATE payments SET amount = -1, "netAmount" = 0 WHERE id = $1`,
        [pay1],
      ),
    ).toContain('CHK_payments_money');
    expect(
      await fails(`UPDATE payments SET "refundAmount" = 101 WHERE id = $1`, [
        pay1,
      ]),
    ).toContain('CHK_payments_money');
    expect(
      await fails(`UPDATE payments SET "gatewayFee" = -1 WHERE id = $1`, [
        pay1,
      ]),
    ).toContain('CHK_payments_money');
    expect(
      await fails(`UPDATE refunds SET "platformFeeRefunded" = 11`),
    ).toContain('CHK_refunds_money');
    expect(await fails(`UPDATE refunds SET "refundAmount" = 11`)).toContain(
      'CHK_refunds_money',
    );
    expect(
      await fails(
        `UPDATE cancellation_policy_tiers SET "refundPercentage" = 100.01`,
      ),
    ).toContain('CHK_cancellation_policy_tiers_values');
    expect(
      await fails(
        `UPDATE cancellation_policy_tiers SET "hoursBeforeDeparture" = -1`,
      ),
    ).toContain('CHK_cancellation_policy_tiers_values');
    expect(
      await fails(`UPDATE users SET "companyId" = NULL WHERE id = $1`, [admin]),
    ).toContain('CHK_users_company');
    expect(
      await fails(
        `INSERT INTO users ("firstName", "lastName", phone, realm, role, "companyId")
         VALUES ('Su', 'Per', '0911005103', 'SYSTEM', 'SUPER_ADMIN', $1)`,
        [company],
      ),
    ).toContain('CHK_users_company');
    // the bounds themselves are allowed
    expect(
      await fails(
        `UPDATE cancellation_policy_tiers SET "refundPercentage" = 100, "hoursBeforeDeparture" = 0`,
      ),
    ).toBeNull();
    expect(
      await fails(
        `UPDATE refunds SET "refundAmount" = 10, "platformFeeRefunded" = 10`,
      ),
    ).toBeNull();
    expect(
      await fails(`UPDATE payments SET "refundAmount" = 100 WHERE id = $1`, [
        pay1,
      ]),
    ).toBeNull();
    expect(
      await fails(
        `INSERT INTO users ("firstName", "lastName", phone, realm, role) VALUES ('Su', 'Per', '0911005103', 'SYSTEM', 'SUPER_ADMIN')`,
      ),
    ).toBeNull();
  });

  it('the rollback returns the columns to text with the same values and drops the rules', async () => {
    expect(await pgError(rollbackSql)).toBeNull();
    expect(await columnTypes()).toEqual({
      'bookings.cancellationPolicyId': 'varchar',
      'payments.companyId': 'varchar',
      'payments.payerId': 'varchar',
      'refunds.paymentId': 'varchar',
    });
    expect(await constraintNames()).toEqual([]);
    const { rows } = await db.query<{ payerId: string; paymentId: string }>(
      `SELECT p."payerId", r."paymentId" FROM payments p JOIN refunds r ON r."paymentId" = p.id::text WHERE p.id = $1`,
      [pay1],
    );
    expect(rows).toEqual([{ payerId: payer, paymentId: pay1 }]);
  });
});
