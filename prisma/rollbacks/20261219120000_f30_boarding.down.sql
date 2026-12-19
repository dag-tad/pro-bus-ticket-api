-- Reverses prisma/migrations/20261219120000_f30_boarding.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F30 boarding;
--   2. run this script against the database (it stops if a conductor is assigned, a
--      passenger was boarded by someone on record, or a trip was completed through F30,
--      since that would be lost);
--   3. npx prisma migrate resolve --rolled-back 20261219120000_f30_boarding
-- The QR tokens are dropped; they carry no data of their own.

DO $$
DECLARE
  assigned int;
  boarded int;
  completed int;
BEGIN
  SELECT count(*) INTO assigned FROM "trips" WHERE "conductorId" IS NOT NULL;
  SELECT count(*) INTO boarded FROM "booking_passengers" WHERE "boardedById" IS NOT NULL;
  SELECT count(*) INTO completed FROM "trips" WHERE "completedAt" IS NOT NULL;
  IF assigned > 0 OR boarded > 0 OR completed > 0 THEN
    RAISE EXCEPTION 'F30 rollback: % conductor assignment(s), % boarding record(s) and % trip completion(s) would be lost.',
      assigned, boarded, completed
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

DROP INDEX IF EXISTS "IDX_trips_driverId";
DROP INDEX IF EXISTS "IDX_trips_conductorId";
ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "FK_trips_completedById";
ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "FK_trips_conductorId";
ALTER TABLE "trips" DROP COLUMN IF EXISTS "completedById";
ALTER TABLE "trips" DROP COLUMN IF EXISTS "completedAt";
ALTER TABLE "trips" DROP COLUMN IF EXISTS "conductorId";

DROP INDEX IF EXISTS "UQ_booking_passengers_boardingToken";
ALTER TABLE "booking_passengers" DROP CONSTRAINT IF EXISTS "FK_booking_passengers_boardedById";
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "boardedById";
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "boardingToken";

COMMIT;
