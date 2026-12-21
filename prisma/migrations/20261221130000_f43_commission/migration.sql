-- F43: company commission is configured and applied (SRD AD02, BR04; decisions 2026-12-21).
--   transport_companies."commissionType" / "commissionValue"  (existing) a percent of each seat
--                                    fare, or a fixed ETB amount per seat; set by the super admin.
--                                    No 5–10 % band (user decision); a percentage is at most 100.
--   bookings."commissionType", "commissionRate", "commissionAmount"
--                                    the company's setting and the commission when a booking is
--                                    paid online. Charged on the seat fares (not the service fee)
--                                    and kept when seats are refunded. A cash counter sale carries
--                                    none (amount 0, no type). Bookings paid before F43 stay null.
--   booking_passengers."commissionAmount"  each seat's share.
-- Rollback: prisma/rollbacks/20261221130000_f43_commission.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
DECLARE
  bad int;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'bookings' AND column_name = 'commissionAmount') THEN
    RAISE EXCEPTION 'F43: bookings."commissionAmount" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_column';
  END IF;
  SELECT count(*) INTO bad FROM "transport_companies"
   WHERE "commissionValue" < 0 OR ("commissionType" = 'percentage' AND "commissionValue" > 100);
  IF bad > 0 THEN
    RAISE EXCEPTION 'F43: % transport compan(y/ies) have a negative commission or a percentage over 100. Correct them before running this migration.', bad
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

BEGIN;

ALTER TABLE "bookings" ADD COLUMN "commissionType" "transport_companies_commissiontype_enum";
ALTER TABLE "bookings" ADD COLUMN "commissionRate" DECIMAL(10,2);
ALTER TABLE "bookings" ADD COLUMN "commissionAmount" DECIMAL(10,2);
ALTER TABLE "booking_passengers" ADD COLUMN "commissionAmount" DECIMAL(10,2);

ALTER TABLE "bookings" ADD CONSTRAINT "CHK_bookings_commission" CHECK (
  ("commissionAmount" IS NULL OR "commissionAmount" >= 0)
  AND ("commissionType" IS NULL) = ("commissionRate" IS NULL)
  AND ("commissionType" IS NULL OR "commissionAmount" IS NOT NULL)
  AND ("commissionRate" IS NULL OR "commissionRate" >= 0)
);
ALTER TABLE "booking_passengers" ADD CONSTRAINT "CHK_booking_passengers_commission"
  CHECK ("commissionAmount" IS NULL OR "commissionAmount" >= 0);
ALTER TABLE "transport_companies" ADD CONSTRAINT "CHK_transport_companies_commission" CHECK (
  "commissionValue" >= 0 AND ("commissionType" <> 'percentage' OR "commissionValue" <= 100)
);

COMMIT;
