-- Reverses prisma/migrations/20261231100000_user_consents.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code that does not record consents;
--   2. run this script against the database (it drops every recorded consent);
--   3. npx prisma migrate resolve --rolled-back 20261231100000_user_consents

BEGIN;

DROP TABLE IF EXISTS "user_consents";

COMMIT;
