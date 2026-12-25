-- Company status notifications (decisions 2026-12-25).
--   notifications_kind_enum.company_status
--                           a company admin told that the super admin changed the
--                           company's status (SMS and email, when the super admin asks).
--   notifications.channel   sms (default: every existing row) or email.
--   notifications.email     the address of an email notification; null for SMS.
-- Only adds an enum value, a defaulted column and a nullable column; no data changes.
-- Rollback: prisma/rollbacks/20261225100000_company_status_notifications.down.sql

ALTER TYPE "notifications_kind_enum" ADD VALUE IF NOT EXISTS 'company_status';

BEGIN;

CREATE TYPE "notifications_channel_enum" AS ENUM ('sms', 'email');

ALTER TABLE "notifications"
  ADD COLUMN "channel" "notifications_channel_enum" NOT NULL DEFAULT 'sms',
  ADD COLUMN "email" VARCHAR(254);

-- An email notification has its address; an SMS has none.
ALTER TABLE "notifications"
  ADD CONSTRAINT "CHK_notifications_channel_email" CHECK (
    ("channel" = 'email' AND "email" IS NOT NULL) OR ("channel" = 'sms' AND "email" IS NULL)
  );

COMMIT;
