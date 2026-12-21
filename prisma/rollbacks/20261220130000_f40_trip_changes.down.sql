-- Reverses prisma/migrations/20261220130000_f40_trip_changes.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F40;
--   2. run this script against the database (it stops if a booking may still be cancelled
--      for free after a schedule change, or a trip records who cancelled it, since that
--      would be lost);
--   3. npx prisma migrate resolve --rolled-back 20261220130000_f40_trip_changes

DO $$
DECLARE
  changed int;
  cancelled int;
BEGIN
  SELECT count(*) INTO changed FROM "bookings" WHERE "scheduleChangedAt" IS NOT NULL;
  SELECT count(*) INTO cancelled FROM "trips"
   WHERE "cancelledAt" IS NOT NULL OR "cancelledById" IS NOT NULL OR "cancellationReason" IS NOT NULL;
  IF changed > 0 OR cancelled > 0 THEN
    RAISE EXCEPTION 'F40 rollback: % booking(s) with a schedule change and % trip(s) cancelled by their company would lose those records.',
      changed, cancelled
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "FK_trips_cancelledById";
ALTER TABLE "trips" DROP COLUMN IF EXISTS "cancellationReason";
ALTER TABLE "trips" DROP COLUMN IF EXISTS "cancelledById";
ALTER TABLE "trips" DROP COLUMN IF EXISTS "cancelledAt";
ALTER TABLE "bookings" DROP COLUMN IF EXISTS "scheduleChangedAt";

COMMIT;
