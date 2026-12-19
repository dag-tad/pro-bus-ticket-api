-- Reverses prisma/migrations/20261219130000_f31_sales_bookings.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F31 sales bookings;
--   2. run this script against the database (it stops if a booking records its sales
--      person, since that would be lost);
--   3. npx prisma migrate resolve --rolled-back 20261219130000_f31_sales_bookings

DO $$
DECLARE
  sales_bookings int;
BEGIN
  SELECT count(*) INTO sales_bookings FROM "bookings" WHERE "createdById" IS NOT NULL;
  IF sales_bookings > 0 THEN
    RAISE EXCEPTION 'F31 rollback: % booking(s) made by sales staff would lose their sales person.',
      sales_bookings
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

DROP INDEX IF EXISTS "IDX_bookings_createdById_createdAt";
ALTER TABLE "bookings" DROP CONSTRAINT IF EXISTS "FK_bookings_createdById";
ALTER TABLE "bookings" DROP COLUMN IF EXISTS "createdById";

COMMIT;
