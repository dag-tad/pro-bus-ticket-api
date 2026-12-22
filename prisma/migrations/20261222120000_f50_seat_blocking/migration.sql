-- F50: the company admin blocks seats of an open trip (SRD TC05; decisions 2026-12-22).
--   trip_seats."blockedAt", "blockedById", "blockReason"
--                        a seat blocked by the company admin: status BLOCKED, out of sale for
--                        everyone (online and counter) until unblocked, still counted in the
--                        trip's total seats. A BLOCKED row without "blockedAt" keeps its F40
--                        meaning: a seat the trip's bus no longer has (not counted).
--   CHK_trip_seats_block the block time and admin go together, only on a BLOCKED seat; a
--                        reason only on a blocked seat.
-- Rollback: prisma/rollbacks/20261222120000_f50_seat_blocking.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'trip_seats' AND column_name = 'blockedAt') THEN
    RAISE EXCEPTION 'F50: trip_seats."blockedAt" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_column';
  END IF;
END $$;

BEGIN;

ALTER TABLE "trip_seats" ADD COLUMN "blockedAt" TIMESTAMPTZ(6);
ALTER TABLE "trip_seats" ADD COLUMN "blockedById" UUID;
ALTER TABLE "trip_seats" ADD COLUMN "blockReason" VARCHAR(200);

ALTER TABLE "trip_seats" ADD CONSTRAINT "FK_trip_seats_blockedById" FOREIGN KEY ("blockedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "trip_seats" ADD CONSTRAINT "CHK_trip_seats_block" CHECK (
  ("blockedAt" IS NULL) = ("blockedById" IS NULL)
  AND ("blockedAt" IS NULL OR status = 'BLOCKED')
  AND ("blockReason" IS NULL OR "blockedAt" IS NOT NULL)
);

COMMIT;
