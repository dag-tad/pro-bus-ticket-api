-- F44: SMS records, retries and broadcasts (CLAUDE.md §7.6, SRD AD07; decisions 2026-12-21).
--   notifications   every SMS the platform sends. Booking messages (tickets, confirmations,
--                   cancellations and refunds, trip cancellation, schedule changes, broadcasts)
--                   are written in the transaction that causes them, sent after commit and
--                   retried: 5 attempts at +1, +5, +15 and +60 min, then failed. One-time codes
--                   and account passwords are recorded WITHOUT their text and never retried.
--   broadcasts      a super admin's message to all passenger accounts, the passengers of one
--                   trip, the customers of one company, or company staff.
-- Rollback: prisma/rollbacks/20261221140000_f44_notifications.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF to_regclass('public.notifications') IS NOT NULL OR to_regclass('public.broadcasts') IS NOT NULL THEN
    RAISE EXCEPTION 'F44: the notifications or broadcasts table already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_table';
  END IF;
END $$;

BEGIN;

-- CreateEnum
CREATE TYPE "notifications_kind_enum" AS ENUM ('booking', 'cancellation', 'schedule_change', 'broadcast', 'code', 'password');

-- CreateEnum
CREATE TYPE "notifications_status_enum" AS ENUM ('pending', 'sent', 'failed');

-- CreateEnum
CREATE TYPE "broadcasts_segment_enum" AS ENUM ('all_passengers', 'trip_passengers', 'company_customers', 'company_staff');

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "kind" "notifications_kind_enum" NOT NULL,
    "phone" VARCHAR NOT NULL,
    "message" TEXT,
    "status" "notifications_status_enum" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMPTZ(6),
    "lastError" VARCHAR(200),
    "sentAt" TIMESTAMPTZ(6),
    "bookingId" UUID,
    "tripId" UUID,
    "broadcastId" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_notifications" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "broadcasts" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "segment" "broadcasts_segment_enum" NOT NULL,
    "message" TEXT NOT NULL,
    "tripId" UUID,
    "companyId" UUID,
    "fromDate" VARCHAR(10),
    "toDate" VARCHAR(10),
    "recipientCount" INTEGER NOT NULL,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_broadcasts" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IDX_notifications_status_nextAttemptAt" ON "notifications"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "IDX_notifications_bookingId" ON "notifications"("bookingId");

-- CreateIndex
CREATE INDEX "IDX_notifications_tripId" ON "notifications"("tripId");

-- CreateIndex
CREATE INDEX "IDX_notifications_broadcastId" ON "notifications"("broadcastId");

-- CreateIndex
CREATE INDEX "IDX_notifications_phone" ON "notifications"("phone");

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "FK_notifications_bookingId" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "FK_notifications_tripId" FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "FK_notifications_broadcastId" FOREIGN KEY ("broadcastId") REFERENCES "broadcasts"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "broadcasts" ADD CONSTRAINT "FK_broadcasts_tripId" FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "broadcasts" ADD CONSTRAINT "FK_broadcasts_companyId" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "broadcasts" ADD CONSTRAINT "FK_broadcasts_createdById" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;


-- a code or password never has its text stored; every other message has it
ALTER TABLE "notifications" ADD CONSTRAINT "CHK_notifications_message"
  CHECK (("kind" IN ('code', 'password')) = ("message" IS NULL));
-- pending: due at some time; sent: when; failed or sent: nothing more to do
ALTER TABLE "notifications" ADD CONSTRAINT "CHK_notifications_state" CHECK (
  "attempts" >= 0
  AND ("status" = 'sent') = ("sentAt" IS NOT NULL)
  AND ("status" = 'pending') = ("nextAttemptAt" IS NOT NULL)
);
ALTER TABLE "broadcasts" ADD CONSTRAINT "CHK_broadcasts_audience" CHECK (
  "recipientCount" >= 1
  AND btrim("message") <> ''
  AND ("segment" <> 'trip_passengers' OR "tripId" IS NOT NULL)
  AND ("segment" <> 'company_customers' OR "companyId" IS NOT NULL)
);

COMMIT;
