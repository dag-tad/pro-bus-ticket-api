-- Reverses prisma/migrations/20261217150000_f06_trip_seat_counters.
-- Prisma does not run down migrations. To roll back by hand: run this script, then
--   npx prisma migrate resolve --rolled-back 20261217150000_f06_trip_seat_counters
-- No data is changed.

BEGIN;

ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "CHK_trips_seat_counters";

COMMIT;
