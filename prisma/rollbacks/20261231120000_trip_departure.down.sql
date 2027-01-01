-- Reverses prisma/migrations/20261231120000_trip_departure.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code that does not read or write these columns;
--   2. run this script against the database (it drops every recorded departure);
--   3. npx prisma migrate resolve --rolled-back 20261231120000_trip_departure

BEGIN;

ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "FK_trips_departedById";
ALTER TABLE "trips" DROP COLUMN IF EXISTS "departedById";
ALTER TABLE "trips" DROP COLUMN IF EXISTS "departedAt";

COMMIT;
