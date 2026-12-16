-- =============================================================================
-- Phase B, step 1: trip seat inventory integrity checks (READ ONLY)
-- TRIP_SEAT_INVENTORY_REMEDIATION_PLAN.md §11
--
-- * Changes nothing. Everything runs in a READ ONLY transaction that is rolled
--   back at the end; any accidental write would be rejected by PostgreSQL.
-- * Output contains ids, seat numbers, statuses, timestamps and counts only:
--   no passenger names, phone numbers or ID numbers.
-- * Works before and after the Phase A deploy (uses no new columns).
--
-- Run (psql):
--   psql "<read-only connection string>" -f 01-trip-seat-integrity-checks.sql > phase-b-results.txt
-- or paste into the Neon SQL editor and export each result.
--
-- Definitions used below:
--   paid booking        = status IN ('confirmed','completed')
--   live pending        = status = 'pending' AND "expiresAt" > now()
--   active booking      = status IN ('pending','confirmed','completed')
-- =============================================================================

BEGIN;
SET TRANSACTION READ ONLY;

-- -----------------------------------------------------------------------------
-- SUMMARY: one row per check. Zero everywhere = nothing to repair.
-- -----------------------------------------------------------------------------
SELECT 'C1 duplicate seat number within a trip' AS check_name, count(*) AS problems
FROM (
  SELECT 1 FROM trip_seats GROUP BY "tripId", "seatNumber" HAVING count(*) > 1
) x
UNION ALL
SELECT 'C2 passenger seat on a different trip than its booking', count(*)
FROM booking_passengers bp
JOIN bookings b ON b.id = bp."bookingId"
JOIN trip_seats s ON s.id = bp."tripSeatId"
WHERE s."tripId" <> b."tripId"
UNION ALL
SELECT 'C3 BOOKED seat with no paid booking (F02 damage)', count(*)
FROM trip_seats s
WHERE s.status = 'BOOKED'
  AND NOT EXISTS (
    SELECT 1 FROM booking_passengers bp
    JOIN bookings b ON b.id = bp."bookingId"
    WHERE bp."tripSeatId" = s.id AND b.status IN ('confirmed', 'completed')
  )
UNION ALL
SELECT 'C4 HELD seat with no live pending booking', count(*)
FROM trip_seats s
WHERE s.status = 'HELD'
  AND NOT EXISTS (
    SELECT 1 FROM booking_passengers bp
    JOIN bookings b ON b.id = bp."bookingId"
    WHERE bp."tripSeatId" = s.id AND b.status = 'pending' AND b."expiresAt" > now()
  )
UNION ALL
SELECT 'C5 seat claimed by more than one active booking', count(*)
FROM (
  SELECT bp."tripSeatId"
  FROM booking_passengers bp
  JOIN bookings b ON b.id = bp."bookingId"
  WHERE b.status IN ('pending', 'confirmed', 'completed')
  GROUP BY bp."tripSeatId"
  HAVING count(DISTINCT b.id) > 1
) x
UNION ALL
SELECT 'C6 paid booking seat that is not BOOKED', count(*)
FROM bookings b
JOIN booking_passengers bp ON bp."bookingId" = b.id
JOIN trip_seats s ON s.id = bp."tripSeatId"
WHERE b.status IN ('confirmed', 'completed') AND s.status <> 'BOOKED'
UNION ALL
SELECT 'C7 trip whose seat counters do not match its seats', count(*)
FROM (
  SELECT t.id
  FROM trips t
  LEFT JOIN trip_seats s ON s."tripId" = t.id
  GROUP BY t.id, t."availableSeats", t."bookedSeats"
  HAVING t."availableSeats" <> count(s.id) FILTER (WHERE s.status = 'AVAILABLE')
      OR t."bookedSeats" <> count(s.id) FILTER (WHERE s.status = 'BOOKED')
) x
UNION ALL
SELECT 'C8 order number used by more than one booking', count(*)
FROM (
  SELECT 1 FROM bookings WHERE "orderNumber" IS NOT NULL
  GROUP BY "orderNumber" HAVING count(*) > 1
) x
UNION ALL
SELECT 'C9 paid booking with no passengers', count(*)
FROM bookings b
WHERE b.status IN ('confirmed', 'completed')
  AND NOT EXISTS (SELECT 1 FROM booking_passengers bp WHERE bp."bookingId" = b.id)
UNION ALL
SELECT 'C10 seat owner (bookingId) not matching its booking passengers', count(*)
FROM trip_seats s
WHERE s."bookingId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM booking_passengers bp
    WHERE bp."tripSeatId" = s.id AND bp."bookingId" = s."bookingId"
  )
UNION ALL
SELECT 'INFO paid bookings stored as completed (to become confirmed)', count(*)
FROM bookings WHERE status = 'completed';

SELECT
  (SELECT count(*) FROM trips)              AS trips,
  (SELECT count(*) FROM trip_seats)         AS trip_seats,
  (SELECT count(*) FROM bookings)           AS bookings,
  (SELECT count(*) FROM booking_passengers) AS booking_passengers,
  now()                                     AS checked_at;

-- -----------------------------------------------------------------------------
-- C0: live schema matches the entities (constraints the repair relies on)
-- -----------------------------------------------------------------------------
SELECT c.conrelid::regclass AS table_name, c.contype, pg_get_constraintdef(c.oid) AS definition
FROM pg_constraint c
WHERE c.conrelid::regclass::text IN ('trip_seats', 'bookings', 'booking_passengers')
ORDER BY 1, 2, 3;

SELECT tablename, indexdef
FROM pg_indexes
WHERE tablename IN ('trip_seats', 'bookings', 'booking_passengers')
ORDER BY 1, 2;

SELECT t.typname AS enum_type, string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder) AS values
FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
WHERE t.typname IN ('trip_seats_status_enum', 'bookings_status_enum')
GROUP BY t.typname;

-- -----------------------------------------------------------------------------
-- DETAILS (first 200 rows each). Only needed where the summary is non-zero.
-- -----------------------------------------------------------------------------

-- C1
SELECT "tripId", "seatNumber", count(*) AS copies
FROM trip_seats GROUP BY "tripId", "seatNumber" HAVING count(*) > 1
ORDER BY 1, 2 LIMIT 200;

-- C2
SELECT bp.id AS booking_passenger_id, b.id AS booking_id, b.status AS booking_status,
       b."tripId" AS booking_trip, s."tripId" AS seat_trip, bp."seatNumber"
FROM booking_passengers bp
JOIN bookings b ON b.id = bp."bookingId"
JOIN trip_seats s ON s.id = bp."tripSeatId"
WHERE s."tripId" <> b."tripId"
ORDER BY b."createdAt" LIMIT 200;

-- C3 per trip: how many seats are wrongly BOOKED, and is the trip still in the future?
SELECT t.id AS trip_id, t."departureTime", t.status AS trip_status,
       t."departureTime" > now() AS upcoming,
       count(*) AS orphan_booked_seats,
       string_agg(s."seatNumber", ',' ORDER BY s."seatNumber") AS seat_numbers
FROM trip_seats s
JOIN trips t ON t.id = s."tripId"
WHERE s.status = 'BOOKED'
  AND NOT EXISTS (
    SELECT 1 FROM booking_passengers bp
    JOIN bookings b ON b.id = bp."bookingId"
    WHERE bp."tripSeatId" = s.id AND b.status IN ('confirmed', 'completed')
  )
GROUP BY t.id, t."departureTime", t.status
ORDER BY upcoming DESC, t."departureTime" LIMIT 200;

-- C4
SELECT s.id AS seat_id, s."tripId", s."seatNumber", s."bookingId", s."expiresAt", s."updatedAt"
FROM trip_seats s
WHERE s.status = 'HELD'
  AND NOT EXISTS (
    SELECT 1 FROM booking_passengers bp
    JOIN bookings b ON b.id = bp."bookingId"
    WHERE bp."tripSeatId" = s.id AND b.status = 'pending' AND b."expiresAt" > now()
  )
ORDER BY s."updatedAt" LIMIT 200;

-- C5
SELECT bp."tripSeatId", s."tripId", s."seatNumber", s.status AS seat_status,
       string_agg(b.id || ':' || b.status, ', ' ORDER BY b."createdAt") AS bookings
FROM booking_passengers bp
JOIN bookings b ON b.id = bp."bookingId"
JOIN trip_seats s ON s.id = bp."tripSeatId"
WHERE b.status IN ('pending', 'confirmed', 'completed')
GROUP BY bp."tripSeatId", s."tripId", s."seatNumber", s.status
HAVING count(DISTINCT b.id) > 1
LIMIT 200;

-- C6
SELECT b.id AS booking_id, b.status AS booking_status, b."paymentTime", s.id AS seat_id,
       s."tripId", s."seatNumber", s.status AS seat_status
FROM bookings b
JOIN booking_passengers bp ON bp."bookingId" = b.id
JOIN trip_seats s ON s.id = bp."tripSeatId"
WHERE b.status IN ('confirmed', 'completed') AND s.status <> 'BOOKED'
ORDER BY b."createdAt" LIMIT 200;

-- C7
SELECT t.id AS trip_id, t."departureTime", t."totalSeats",
       t."availableSeats" AS stored_available,
       count(s.id) FILTER (WHERE s.status = 'AVAILABLE') AS actual_available,
       t."bookedSeats" AS stored_booked,
       count(s.id) FILTER (WHERE s.status = 'BOOKED') AS actual_booked,
       count(s.id) AS seat_rows
FROM trips t
LEFT JOIN trip_seats s ON s."tripId" = t.id
GROUP BY t.id, t."departureTime", t."totalSeats", t."availableSeats", t."bookedSeats"
HAVING t."availableSeats" <> count(s.id) FILTER (WHERE s.status = 'AVAILABLE')
    OR t."bookedSeats" <> count(s.id) FILTER (WHERE s.status = 'BOOKED')
ORDER BY t."departureTime" DESC LIMIT 200;

-- C8
SELECT "orderNumber", count(*) AS bookings, string_agg(id || ':' || status, ', ') AS booking_ids
FROM bookings WHERE "orderNumber" IS NOT NULL
GROUP BY "orderNumber" HAVING count(*) > 1 LIMIT 200;

-- C9
SELECT b.id AS booking_id, b.status, b."tripId", b."orderNumber", b."paymentTime", b."createdAt"
FROM bookings b
WHERE b.status IN ('confirmed', 'completed')
  AND NOT EXISTS (SELECT 1 FROM booking_passengers bp WHERE bp."bookingId" = b.id)
ORDER BY b."createdAt" LIMIT 200;

-- C10
SELECT s.id AS seat_id, s."tripId", s."seatNumber", s.status, s."bookingId"
FROM trip_seats s
WHERE s."bookingId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM booking_passengers bp
    WHERE bp."tripSeatId" = s.id AND bp."bookingId" = s."bookingId"
  )
LIMIT 200;

ROLLBACK;
