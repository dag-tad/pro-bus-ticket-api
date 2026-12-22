-- Reverses prisma/migrations/20261222140000_f52_one_enabled_policy.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F52;
--   2. run this script against the database (no data changes);
--   3. npx prisma migrate resolve --rolled-back 20261222140000_f52_one_enabled_policy

DROP INDEX IF EXISTS "UQ_cancellation_policies_enabled_company";
