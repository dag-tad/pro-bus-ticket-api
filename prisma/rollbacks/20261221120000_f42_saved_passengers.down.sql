-- Reverses prisma/migrations/20261221120000_f42_saved_passengers.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F42;
--   2. run this script against the database (it stops while any saved passenger exists,
--      since passengers' address books would be lost);
--   3. npx prisma migrate resolve --rolled-back 20261221120000_f42_saved_passengers

DO $$
DECLARE
  saved int;
BEGIN
  SELECT count(*) INTO saved FROM "saved_passengers";
  IF saved > 0 THEN
    RAISE EXCEPTION 'F42 rollback: % saved passenger(s) would be lost.', saved
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

ALTER TABLE "booking_passengers" DROP CONSTRAINT IF EXISTS "FK_booking_passengers_savedPassengerId";
DROP INDEX IF EXISTS "IDX_booking_passengers_savedPassengerId";
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "savedPassengerId";
DROP TABLE IF EXISTS "saved_passengers";

COMMIT;
