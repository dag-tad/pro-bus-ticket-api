-- Reverses prisma/migrations/20261218120000_f26_booking_reference_contact_payments.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code that no longer writes these columns or payment rows
--      without a method/channel;
--   2. run this script against the database (it stops if a payment has no method or
--      channel, since those columns become required again);
--   3. npx prisma migrate resolve --rolled-back 20261218120000_f26_booking_reference_contact_payments
-- Booking references and contact details are dropped and cannot be recovered.

DO $$
DECLARE
  open_payments int;
BEGIN
  SELECT count(*) INTO open_payments FROM "payments"
  WHERE "paymentMethod" IS NULL OR "paymentChannel" IS NULL;
  IF open_payments > 0 THEN
    RAISE EXCEPTION 'F26 rollback: % payment(s) have no method or channel. Fill or remove them first.', open_payments
      USING ERRCODE = 'not_null_violation';
  END IF;
END $$;

BEGIN;

DROP INDEX IF EXISTS "IDX_payments_bookingId";
ALTER TABLE "payments" ALTER COLUMN "paymentChannel" SET NOT NULL;
ALTER TABLE "payments" ALTER COLUMN "paymentMethod" SET NOT NULL;

DROP INDEX IF EXISTS "UQ_bookings_bookingReference";
ALTER TABLE "bookings" DROP COLUMN IF EXISTS "contactPhone";
ALTER TABLE "bookings" DROP COLUMN IF EXISTS "contactName";
ALTER TABLE "bookings" DROP COLUMN IF EXISTS "bookingReference";

COMMIT;
