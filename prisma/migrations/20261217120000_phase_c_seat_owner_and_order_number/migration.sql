-- Phase C database constraints (TRIP_SEAT_INVENTORY_REMEDIATION_PLAN.md §8, K1 and K2;
-- PRISMA_MIGRATION_PLAN.md step 7). Rollback: prisma/rollbacks/20261217120000_phase_c_seat_owner_and_order_number.down.sql
--
-- Before deploying: the Phase B checks must report no rows that break these rules
-- (HELD/BOOKED seats without a booking, free seats with a booking, duplicate order
-- numbers). If any exist, the check below stops the migration with a message that
-- names the rule, before anything is changed. The DDL runs in an explicit
-- transaction: without it `prisma migrate deploy` keeps K1 when K2 fails (seen on
-- PostgreSQL 18). A failed migration blocks later deploys (P3009) until
-- `prisma migrate resolve --rolled-back <name>` is run after the repair.

DO $$
DECLARE
  seats_without_owner int;
  free_seats_with_owner int;
  duplicate_order_numbers int;
BEGIN
  SELECT count(*) INTO seats_without_owner
  FROM trip_seats WHERE status IN ('HELD', 'BOOKED') AND "bookingId" IS NULL;
  SELECT count(*) INTO free_seats_with_owner
  FROM trip_seats WHERE status IN ('AVAILABLE', 'BLOCKED') AND "bookingId" IS NOT NULL;
  IF seats_without_owner > 0 OR free_seats_with_owner > 0 THEN
    RAISE EXCEPTION 'Phase C (K1): % HELD/BOOKED seat(s) without a booking and % AVAILABLE/BLOCKED seat(s) with one. Run the Phase B repair first.',
      seats_without_owner, free_seats_with_owner
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT count(*) INTO duplicate_order_numbers
  FROM (SELECT 1 FROM bookings WHERE "orderNumber" IS NOT NULL
        GROUP BY "orderNumber" HAVING count(*) > 1) duplicates;
  IF duplicate_order_numbers > 0 THEN
    RAISE EXCEPTION 'Phase C (K2): % order number(s) shared by more than one booking. Run the Phase B repair first.',
      duplicate_order_numbers
      USING ERRCODE = 'unique_violation';
  END IF;
END $$;

BEGIN;

-- K1: a held or booked seat always has an owning booking; a free or blocked seat never does.
-- Side effect: deleting a booking that still owns a HELD/BOOKED seat is rejected
-- (the FK's ON DELETE SET NULL would break the rule). The app never deletes bookings.
ALTER TABLE "trip_seats"
  ADD CONSTRAINT "CHK_trip_seats_status_owner" CHECK (
    (status IN ('HELD', 'BOOKED') AND "bookingId" IS NOT NULL)
    OR (status IN ('AVAILABLE', 'BLOCKED') AND "bookingId" IS NULL)
  );

-- K2: a payment-gateway order number identifies at most one booking.
CREATE UNIQUE INDEX "UQ_bookings_orderNumber"
  ON "bookings" ("orderNumber")
  WHERE "orderNumber" IS NOT NULL;

COMMIT;
