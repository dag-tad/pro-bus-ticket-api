-- F40: trips can be edited, cancelled by their company, or deleted if never booked (decisions 2026-12-20).
--   bookings."scheduleChangedAt"   when the trip departure moved by an hour or more after the booking
--                                  was made; the booker may then cancel with the full amount refunded.
--   trips."cancelledAt", "cancelledById", "cancellationReason"
--                                  when, by whom and why the company cancelled the trip.
-- Rollback: prisma/rollbacks/20261220130000_f40_trip_changes.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'bookings' AND column_name = 'scheduleChangedAt') THEN
    RAISE EXCEPTION 'F40: bookings."scheduleChangedAt" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_column';
  END IF;
END $$;

BEGIN;

ALTER TABLE "bookings" ADD COLUMN "scheduleChangedAt" TIMESTAMPTZ(6);
ALTER TABLE "trips" ADD COLUMN "cancelledAt" TIMESTAMPTZ(6);
ALTER TABLE "trips" ADD COLUMN "cancelledById" UUID;
ALTER TABLE "trips" ADD COLUMN "cancellationReason" VARCHAR;
ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_cancelledById"
  FOREIGN KEY ("cancelledById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

COMMIT;
