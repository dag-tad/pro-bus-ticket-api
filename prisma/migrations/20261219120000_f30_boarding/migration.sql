-- F30: boarding verification, conductor assignment and trip completion (decisions 2026-12-19).
--   booking_passengers."boardingToken"  random QR credential of one seat (unique; null until paid).
--   booking_passengers."boardedById"    the crew member or company admin who boarded the passenger.
--   trips."conductorId"                 the conductor the company admin assigned to the trip.
--   trips."completedAt", "completedById" when and by whom the trip was marked completed.
-- Seats already paid for (a ticket number, not cancelled, booking confirmed or completed) get a
-- token here: two random v4 UUIDs without hyphens, 64 hex characters, like the application's.
-- Rollback: prisma/rollbacks/20261219120000_f30_boarding.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'booking_passengers' AND column_name = 'boardingToken') THEN
    RAISE EXCEPTION 'F30: booking_passengers."boardingToken" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_column';
  END IF;
END $$;

BEGIN;

ALTER TABLE "booking_passengers" ADD COLUMN "boardingToken" VARCHAR(64);
ALTER TABLE "booking_passengers" ADD COLUMN "boardedById" UUID;
ALTER TABLE "booking_passengers" ADD CONSTRAINT "FK_booking_passengers_boardedById"
  FOREIGN KEY ("boardedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

UPDATE "booking_passengers" bp
   SET "boardingToken" = replace(uuid_generate_v4()::text || uuid_generate_v4()::text, '-', '')
  FROM "bookings" b
 WHERE b."id" = bp."bookingId"
   AND b."status" IN ('confirmed', 'completed')
   AND bp."ticketNumber" IS NOT NULL
   AND bp."cancelledAt" IS NULL;

CREATE UNIQUE INDEX "UQ_booking_passengers_boardingToken" ON "booking_passengers"("boardingToken");

ALTER TABLE "trips" ADD COLUMN "conductorId" UUID;
ALTER TABLE "trips" ADD COLUMN "completedAt" TIMESTAMPTZ(6);
ALTER TABLE "trips" ADD COLUMN "completedById" UUID;
ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_conductorId"
  FOREIGN KEY ("conductorId") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_completedById"
  FOREIGN KEY ("completedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE INDEX "IDX_trips_conductorId" ON "trips"("conductorId");
CREATE INDEX "IDX_trips_driverId" ON "trips"("driverId");

COMMIT;
