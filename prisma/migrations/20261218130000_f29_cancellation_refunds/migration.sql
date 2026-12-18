-- F29: cancellation of whole bookings or chosen seats, with a refund collected from the
-- company (decisions 2026-12-18).
--   booking_passengers."cancelledAt"  when the seat was cancelled (null = active).
--   booking_passengers."refundId"     the refund that covers it.
--   refunds."paymentId"               no longer required: bookings paid before F26 have no
--                                     payment row.
--   refunds("bookingId")              index for the refunds of a booking.
-- Rollback: prisma/rollbacks/20261218130000_f29_cancellation_refunds.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'booking_passengers' AND column_name = 'cancelledAt') THEN
    RAISE EXCEPTION 'F29: booking_passengers."cancelledAt" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_column';
  END IF;
END $$;

BEGIN;

ALTER TABLE "booking_passengers" ADD COLUMN "cancelledAt" TIMESTAMPTZ(6);
ALTER TABLE "booking_passengers" ADD COLUMN "refundId" UUID;
ALTER TABLE "booking_passengers" ADD CONSTRAINT "FK_booking_passengers_refundId"
  FOREIGN KEY ("refundId") REFERENCES "refunds"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE INDEX "IDX_booking_passengers_refundId" ON "booking_passengers"("refundId");

ALTER TABLE "refunds" ALTER COLUMN "paymentId" DROP NOT NULL;
CREATE INDEX "IDX_refunds_bookingId" ON "refunds"("bookingId");

COMMIT;
