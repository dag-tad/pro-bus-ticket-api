-- F42: saved passengers (SRD PB09, PR01–PR07; decisions 2026-12-21).
--   saved_passengers                 a signed-in passenger's address book: full name, optional
--                                    phone, national ID and private label. No limit per account.
--                                    A national ID appears once per account (stored trimmed and
--                                    upper-cased); a phone may repeat (a family phone).
--   booking_passengers."savedPassengerId"
--                                    the saved passenger a seat was booked for. Booking copies the
--                                    details, so editing or deleting the entry never changes the
--                                    booking; deleting it only clears this link.
-- Rollback: prisma/rollbacks/20261221120000_f42_saved_passengers.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF to_regclass('public.saved_passengers') IS NOT NULL THEN
    RAISE EXCEPTION 'F42: the saved_passengers table already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_table';
  END IF;
END $$;

BEGIN;

CREATE TABLE "saved_passengers" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "ownerId" UUID NOT NULL,
    "label" VARCHAR(30),
    "fullName" VARCHAR(100) NOT NULL,
    "phoneNumber" VARCHAR,
    "idNumber" VARCHAR(50),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_saved_passengers" PRIMARY KEY ("id"),
    CONSTRAINT "CHK_saved_passengers_fullName" CHECK (btrim("fullName") <> ''),
    -- the per-account uniqueness below relies on one spelling per ID
    CONSTRAINT "CHK_saved_passengers_idNumber" CHECK ("idNumber" IS NULL OR ("idNumber" <> '' AND "idNumber" = upper(btrim("idNumber"))))
);

CREATE UNIQUE INDEX "UQ_saved_passengers_ownerId_idNumber" ON "saved_passengers"("ownerId", "idNumber");

ALTER TABLE "saved_passengers" ADD CONSTRAINT "FK_saved_passengers_ownerId"
  FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "booking_passengers" ADD COLUMN "savedPassengerId" UUID;

CREATE INDEX "IDX_booking_passengers_savedPassengerId" ON "booking_passengers"("savedPassengerId");

ALTER TABLE "booking_passengers" ADD CONSTRAINT "FK_booking_passengers_savedPassengerId"
  FOREIGN KEY ("savedPassengerId") REFERENCES "saved_passengers"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

COMMIT;
