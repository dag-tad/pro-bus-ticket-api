-- F06: trip seat counters can never be negative or add up to more than the
-- trip's seats. HELD and BLOCKED seats are in neither counter, so the sum may be
-- below totalSeats.
-- Rollback: prisma/rollbacks/20261217150000_f06_trip_seat_counters.down.sql
--
-- The check stops the migration with a message before anything changes; the DDL
-- runs in an explicit transaction (prisma migrate deploy runs statements one by one).

DO $$
DECLARE
  bad_trips int;
BEGIN
  SELECT count(*) INTO bad_trips
  FROM trips
  WHERE "availableSeats" < 0
     OR "bookedSeats" < 0
     OR "availableSeats" + "bookedSeats" > "totalSeats";
  IF bad_trips > 0 THEN
    RAISE EXCEPTION 'F06: % trip(s) have negative seat counters or more counted seats than seats. Recompute the counters from trip_seats first.',
      bad_trips
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

BEGIN;

ALTER TABLE "trips"
  ADD CONSTRAINT "CHK_trips_seat_counters" CHECK (
    "availableSeats" >= 0
    AND "bookedSeats" >= 0
    AND "availableSeats" + "bookedSeats" <= "totalSeats"
  );

COMMIT;
