-- Reverses prisma/migrations/20261231110000_user_profile_fields.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code that does not read or write these columns;
--   2. run this script against the database (it drops every stored value);
--   3. npx prisma migrate resolve --rolled-back 20261231110000_user_profile_fields

BEGIN;

ALTER TABLE "users" DROP COLUMN IF EXISTS "city";
ALTER TABLE "users" DROP COLUMN IF EXISTS "nationalId";

COMMIT;
