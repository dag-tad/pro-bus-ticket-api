/**
 * PrismaService's transaction limits. After a pause the pool opens a new
 * connection to Neon (and Neon may wake its compute first), which can take
 * longer than Prisma's default 2 s `maxWait`: pages failed with P2028
 * "Unable to start a transaction in the given time" (seen on the Register Bus
 * page). Here the wait is made by keeping every pool connection busy.
 */
import { ConfigService } from '@nestjs/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from 'src/generated/prisma/client';
import {
  DEFAULT_TRANSACTION_OPTIONS,
  PrismaService,
  buildPoolConfig,
} from 'src/prisma/prisma.service';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

/** pg's default pool size, which PrismaService keeps. */
const POOL_SIZE = 10;
const BUSY_MS = 5_000;

let prisma: PrismaService;

beforeAll(async () => {
  const raw = testDatabaseUrl();
  await resetSchemaFromMigrations(raw);
  const url = withoutTls(raw);
  prisma = new PrismaService({ get: () => url } as unknown as ConfigService);
  await prisma.$connect();
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

/** Holds every pool connection for `ms`, in interactive transactions. */
function occupyPool(client: PrismaClient, ms: number): Promise<unknown> {
  return Promise.all(
    Array.from({ length: POOL_SIZE }, () =>
      client.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_sleep(${ms / 1000})`);
        },
        { maxWait: 10_000, timeout: ms + 10_000 },
      ),
    ),
  );
}

it('transactions wait up to 10 s for a connection, and may run for 30 s', () => {
  expect(DEFAULT_TRANSACTION_OPTIONS).toEqual({
    maxWait: 10_000,
    timeout: 30_000,
  });
});

it('a list query (batch transaction) waits for a busy pool instead of failing with P2028', async () => {
  const busy = occupyPool(prisma, BUSY_MS);
  // Let the ten transactions take their connections.
  await new Promise((r) => setTimeout(r, 1_200));
  const started = Date.now();
  const [rows, count] = await prisma.$transaction([
    prisma.busModel.findMany({ take: 1 }),
    prisma.busModel.count(),
  ]);
  const waited = Date.now() - started;
  await busy;
  expect(Array.isArray(rows)).toBe(true);
  expect(typeof count).toBe('number');
  // It really had to wait longer than the old 2 s default.
  expect(waited).toBeGreaterThan(2_000);
}, 30000);

it('without the default, the same wait failed with P2028 (the client as it was before)', async () => {
  // A batch transaction takes no per-call maxWait: the client's default applies.
  const before = new PrismaClient({
    adapter: new PrismaPg(buildPoolConfig(withoutTls(testDatabaseUrl()))),
  });
  try {
    const busy = occupyPool(before, BUSY_MS);
    await new Promise((r) => setTimeout(r, 1_200));
    // Two queries, like the list queries: a single one runs without a transaction.
    const error = await before
      .$transaction([
        before.busModel.findMany({ take: 1 }),
        before.busModel.count(),
      ])
      .then(
        () => null,
        (e: { code?: string }) => e.code,
      );
    await busy;
    expect(error).toBe('P2028');
  } finally {
    await before.$disconnect();
  }
}, 30000);
