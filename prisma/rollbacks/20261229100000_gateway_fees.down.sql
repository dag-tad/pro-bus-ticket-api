-- Reverses prisma/migrations/20261229100000_gateway_fees.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without gateway fees;
--   2. run this script against the database (it drops every gateway fee, the seeded
--      Chapa fee included);
--   3. npx prisma migrate resolve --rolled-back 20261229100000_gateway_fees
--
-- The audit entries (`gateway_fee.created` / `gateway_fee.updated`, the seed's
-- included) stay: audit_logs is append-only and has no foreign keys, so they remain
-- as history of fees that no longer exist.

BEGIN;

DROP TABLE IF EXISTS "gateway_fees";
DROP TYPE IF EXISTS "payment_gateway_enum";

COMMIT;
