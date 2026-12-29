-- Reverses prisma/migrations/20261230100000_sales_shift_handovers.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without the sales shift summary;
--   2. run this script against the database (it drops every saved handover);
--   3. npx prisma migrate resolve --rolled-back 20261230100000_sales_shift_handovers
--
-- The audit entries (`sales_shift.closed`) stay: audit_logs is append-only and has
-- no foreign keys, so they remain as history of handovers that no longer exist.

BEGIN;

DROP TABLE IF EXISTS "sales_shift_handovers";

COMMIT;
