-- Reverses prisma/migrations/20261218130000_f29_cancellation_refunds.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F29 cancellation;
--   2. run this script against the database (it stops if a seat is recorded as
--      cancelled or a refund has no payment, since that would be lost);
--   3. npx prisma migrate resolve --rolled-back 20261218130000_f29_cancellation_refunds

DO $$
DECLARE
  cancelled_seats int;
  refunds_without_payment int;
BEGIN
  SELECT count(*) INTO cancelled_seats FROM "booking_passengers" WHERE "cancelledAt" IS NOT NULL;
  SELECT count(*) INTO refunds_without_payment FROM "refunds" WHERE "paymentId" IS NULL;
  IF cancelled_seats > 0 OR refunds_without_payment > 0 THEN
    RAISE EXCEPTION 'F29 rollback: % cancelled seat(s) and % refund(s) without a payment would be lost.',
      cancelled_seats, refunds_without_payment
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

DROP INDEX IF EXISTS "IDX_refunds_bookingId";
ALTER TABLE "refunds" ALTER COLUMN "paymentId" SET NOT NULL;

DROP INDEX IF EXISTS "IDX_booking_passengers_refundId";
ALTER TABLE "booking_passengers" DROP CONSTRAINT IF EXISTS "FK_booking_passengers_refundId";
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "refundId";
ALTER TABLE "booking_passengers" DROP COLUMN IF EXISTS "cancelledAt";

COMMIT;
