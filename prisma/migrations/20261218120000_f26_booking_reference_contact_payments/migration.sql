-- F26: our own booking reference, the booking's contact details, and payment rows for
-- guests (decisions 2026-12-18).
--   bookings."bookingReference"  BT- + 8 characters without look-alikes, unique; existing
--                                bookings get one here.
--   bookings."contactName", "contactPhone"  the person who books and pays (optional for
--                                old rows).
--   payments."paymentMethod", "paymentChannel"  no longer required (not known from
--                                StarPay; user decision).
--   payments("bookingId")         index for the payment of a booking.
-- Rollback: prisma/rollbacks/20261218120000_f26_booking_reference_contact_payments.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'bookings' AND column_name = 'bookingReference') THEN
    RAISE EXCEPTION 'F26: bookings."bookingReference" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_column';
  END IF;
END $$;

BEGIN;

ALTER TABLE "bookings" ADD COLUMN "bookingReference" VARCHAR(11);
ALTER TABLE "bookings" ADD COLUMN "contactName" VARCHAR;
ALTER TABLE "bookings" ADD COLUMN "contactPhone" VARCHAR;

-- A reference for every existing booking, retried on the (unlikely) clash.
DO $$
DECLARE
  alphabet CONSTANT text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  b record;
  candidate text;
BEGIN
  FOR b IN SELECT id FROM "bookings" WHERE "bookingReference" IS NULL LOOP
    LOOP
      candidate := 'BT-';
      FOR i IN 1..8 LOOP
        candidate := candidate || substr(alphabet, 1 + floor(random() * length(alphabet))::int, 1);
      END LOOP;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM "bookings" WHERE "bookingReference" = candidate);
    END LOOP;
    UPDATE "bookings" SET "bookingReference" = candidate WHERE id = b.id;
  END LOOP;
END $$;

ALTER TABLE "bookings" ALTER COLUMN "bookingReference" SET NOT NULL;
CREATE UNIQUE INDEX "UQ_bookings_bookingReference" ON "bookings"("bookingReference");

ALTER TABLE "payments" ALTER COLUMN "paymentMethod" DROP NOT NULL;
ALTER TABLE "payments" ALTER COLUMN "paymentChannel" DROP NOT NULL;
CREATE INDEX "IDX_payments_bookingId" ON "payments"("bookingId");

COMMIT;
