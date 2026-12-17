-- Reverses prisma/migrations/20261217140000_f05_platform_fee_rules.
-- Prisma does not run down migrations. To roll back by hand: run this script, then
--   npx prisma migrate resolve --rolled-back 20261217140000_f05_platform_fee_rules
-- No data is changed.

BEGIN;

DROP INDEX IF EXISTS "UQ_platform_fees_enabled_company";
DROP INDEX IF EXISTS "UQ_platform_fees_enabled_global";
ALTER TABLE "platform_fees" DROP CONSTRAINT IF EXISTS "CHK_platform_fees_value";

COMMIT;
