-- F31: bookings made by company sales staff (decisions 2026-12-19).
--   bookings."createdById"  the sales person who made the booking at the counter (null for
--                           bookings made by passengers or guests).
--   bookings("createdById", "createdAt")  index for a sales person's recent bookings and dashboard.
-- Rollback: prisma/rollbacks/20261219130000_f31_sales_bookings.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'bookings' AND column_name = 'createdById') THEN
    RAISE EXCEPTION 'F31: bookings."createdById" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_column';
  END IF;
END $$;

BEGIN;

ALTER TABLE "bookings" ADD COLUMN "createdById" UUID;
ALTER TABLE "bookings" ADD CONSTRAINT "FK_bookings_createdById"
  FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
CREATE INDEX "IDX_bookings_createdById_createdAt" ON "bookings"("createdById", "createdAt");

COMMIT;
