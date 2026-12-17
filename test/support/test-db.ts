import { execSync } from 'child_process';
import { resolve } from 'path';
import { Client } from 'pg';

/**
 * Disposable local test database helpers (PRISMA_MIGRATION_PLAN.md section 7).
 * Never point TEST_DB_URL at a shared or production database: the schema is dropped.
 */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DB_URL;
  if (!url) {
    throw new Error(
      'TEST_DB_URL is not set. Run `npm run test:db:up` and set ' +
        'TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test',
    );
  }
  if (process.env.DB_URL && url === process.env.DB_URL) {
    throw new Error('TEST_DB_URL must not equal DB_URL.');
  }
  const host = new URL(url).hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') {
    throw new Error(
      `Refusing to run against non-local database host "${host}".`,
    );
  }
  return url;
}

/**
 * The local Docker database has no TLS. PrismaService requires TLS unless the URL
 * says otherwise, so the tests say so explicitly.
 */
export function withoutTls(url: string): string {
  if (/[?&]sslmode=/i.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}sslmode=disable`;
}

/** Drops the public schema and rebuilds it from prisma/migrations. */
export async function resetSchemaFromMigrations(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    await client.end();
  }
  execSync('npx prisma migrate deploy', {
    cwd: resolve(__dirname, '..', '..'),
    env: { ...process.env, DIRECT_DB_URL: url },
    stdio: 'pipe',
  });
}
