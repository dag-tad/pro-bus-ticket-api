-- Reverses prisma/migrations/20261217120000_phase_c_seat_owner_and_order_number.
-- Prisma does not run down migrations. To roll back by hand:
--   1. run this script against the database;
--   2. npx prisma migrate resolve --rolled-back 20261217120000_phase_c_seat_owner_and_order_number
--      (only needed if the migration should be re-applied later).
-- No data is changed: only the constraint and the index are dropped.

DROP INDEX IF EXISTS "UQ_bookings_orderNumber";

ALTER TABLE "trip_seats" DROP CONSTRAINT IF EXISTS "CHK_trip_seats_status_owner";
