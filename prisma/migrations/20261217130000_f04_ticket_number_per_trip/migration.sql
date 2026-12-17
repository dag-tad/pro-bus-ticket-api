-- F04 / Q9: passenger ticket numbers are unique per trip (decision 2026-12-17).
-- Adds booking_passengers."tripId" (the trip of the passenger's seat), a unique index
-- on ("tripId", "ticketNumber") and an index for lookups by ticket number.
-- Rollback: prisma/rollbacks/20261217130000_f04_ticket_number_per_trip.down.sql
--
-- The check below stops the migration with a message before anything changes if
-- existing rows cannot satisfy the new rules. The DDL runs in an explicit
-- transaction because `prisma migrate deploy` runs statements one by one.

DO $$
DECLARE
  seat_trip_mismatch int;
  duplicate_ticket_numbers int;
BEGIN
  -- The backfill takes the trip from the seat; it must be the booking's trip too.
  SELECT count(*) INTO seat_trip_mismatch
  FROM booking_passengers bp
  JOIN trip_seats s ON s.id = bp."tripSeatId"
  JOIN bookings b ON b.id = bp."bookingId"
  WHERE s."tripId" <> b."tripId";
  IF seat_trip_mismatch > 0 THEN
    RAISE EXCEPTION 'F04: % booking passenger(s) have a seat on a different trip than their booking (Phase B check C2). Repair them first.',
      seat_trip_mismatch
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT count(*) INTO duplicate_ticket_numbers
  FROM (SELECT 1 FROM booking_passengers bp
        JOIN trip_seats s ON s.id = bp."tripSeatId"
        WHERE bp."ticketNumber" IS NOT NULL
        GROUP BY s."tripId", bp."ticketNumber" HAVING count(*) > 1) duplicates;
  IF duplicate_ticket_numbers > 0 THEN
    RAISE EXCEPTION 'F04: % ticket number(s) are shared by passengers of the same trip. Reissue them first.',
      duplicate_ticket_numbers
      USING ERRCODE = 'unique_violation';
  END IF;
END $$;

BEGIN;

ALTER TABLE "booking_passengers" ADD COLUMN "tripId" UUID;

UPDATE "booking_passengers" bp
SET "tripId" = s."tripId"
FROM "trip_seats" s
WHERE s.id = bp."tripSeatId";

ALTER TABLE "booking_passengers" ALTER COLUMN "tripId" SET NOT NULL;

ALTER TABLE "booking_passengers"
  ADD CONSTRAINT "FK_booking_passengers_tripId"
  FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

CREATE UNIQUE INDEX "UQ_booking_passengers_tripId_ticketNumber"
  ON "booking_passengers"("tripId", "ticketNumber");

CREATE INDEX "IDX_booking_passengers_ticketNumber"
  ON "booking_passengers"("ticketNumber");

COMMIT;
