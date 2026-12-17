/**
 * Runs in Jest's main process before any test. Production runs in UTC
 * (PRISMA_MIGRATION_PLAN.md D6); `timestamp without time zone` values are read
 * in the process time zone, so tests must use the same zone. Setting TZ inside a
 * test file does not work: each test file gets a sandboxed `process.env`.
 */
export default function globalSetup(): void {
  process.env.TZ = 'UTC';
}
