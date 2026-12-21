-- Reverses prisma/migrations/20261221130000_f43_commission.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F43;
--   2. run this script against the database (it stops while any booking records a commission,
--      since those amounts would be lost);
--   3. npx prisma migrate resolve --rolled-back 20261221130000_f43_commission
-- The company commission columns existed before F43 and are kept; only their check is removed.

DO $$
DECLARE
  recorded int;
BEGIN
  SELECT count(*) INTO recorded FROM "bookings" WHERE "commissionAmount" IS NOT NULL;
  IF recorded > 0 THEN
    RAISE EXCEPTION 'F43 rollback: % booking(s) record a commission that would be lost.', recorded
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

ALTER TABLE "transport_companies" DROP CONSTRAINT IF EXISTS "CHK_transport_companies_commission";
ALTER TABLE "booking_passengers" DROP CONSTRAINT IF EXISTS "CHK_booking_passengers_commission";
ALTER TABLE "bookings" DROP CONSTRAINT IF EXISTS "CHK_bookings_commission";
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "commissionAmount";
ALTER TABLE "bookings" DROP COLUMN IF EXISTS "commissionAmount";
ALTER TABLE "bookings" DROP COLUMN IF EXISTS "commissionRate";
ALTER TABLE "bookings" DROP COLUMN IF EXISTS "commissionType";

COMMIT;
