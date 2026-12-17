-- Reverses prisma/migrations/20261217130000_f04_ticket_number_per_trip.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code that no longer writes booking_passengers."tripId";
--   2. run this script against the database;
--   3. npx prisma migrate resolve --rolled-back 20261217130000_f04_ticket_number_per_trip
-- Drops the column (its values can be recomputed from trip_seats) and both indexes.

BEGIN;

DROP INDEX IF EXISTS "IDX_booking_passengers_ticketNumber";
DROP INDEX IF EXISTS "UQ_booking_passengers_tripId_ticketNumber";
ALTER TABLE "booking_passengers" DROP CONSTRAINT IF EXISTS "FK_booking_passengers_tripId";
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "tripId";

COMMIT;
