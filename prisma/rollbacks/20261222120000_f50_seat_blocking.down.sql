-- Reverses prisma/migrations/20261222120000_f50_seat_blocking.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F50;
--   2. run this script against the database. It stops while any seat is blocked by a company
--      admin: without the columns such a seat would look like one the bus no longer has (F40)
--      and drop out of the trip's seat count. Unblock those seats first;
--   3. npx prisma migrate resolve --rolled-back 20261222120000_f50_seat_blocking

DO $$
DECLARE
  blocked int;
BEGIN
  SELECT count(*) INTO blocked FROM "trip_seats" WHERE "blockedAt" IS NOT NULL;
  IF blocked > 0 THEN
    RAISE EXCEPTION 'F50 rollback: % seat(s) are blocked by a company admin; unblock them first.', blocked
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

ALTER TABLE "trip_seats" DROP CONSTRAINT IF EXISTS "CHK_trip_seats_block";
ALTER TABLE "trip_seats" DROP CONSTRAINT IF EXISTS "FK_trip_seats_blockedById";
ALTER TABLE "trip_seats" DROP COLUMN IF EXISTS "blockReason";
ALTER TABLE "trip_seats" DROP COLUMN IF EXISTS "blockedById";
ALTER TABLE "trip_seats" DROP COLUMN IF EXISTS "blockedAt";

COMMIT;
