-- Reverses prisma/migrations/20261225100000_company_status_notifications.
-- Deletes every company_status notification and every email notification record: export
-- them first if they must be kept. Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without this migration's schema changes;
--   2. run this script against the database;
--   3. npx prisma migrate resolve --rolled-back 20261225100000_company_status_notifications

BEGIN;

DELETE FROM "notifications" WHERE "kind" = 'company_status' OR "channel" = 'email';

ALTER TABLE "notifications" DROP CONSTRAINT IF EXISTS "CHK_notifications_channel_email";
ALTER TABLE "notifications" DROP COLUMN IF EXISTS "email", DROP COLUMN IF EXISTS "channel";
DROP TYPE IF EXISTS "notifications_channel_enum";

-- PostgreSQL cannot drop an enum value: the type is rebuilt without company_status.
ALTER TABLE "notifications" DROP CONSTRAINT "CHK_notifications_message";
ALTER TYPE "notifications_kind_enum" RENAME TO "notifications_kind_enum_old";
CREATE TYPE "notifications_kind_enum" AS ENUM
  ('booking', 'rating', 'cancellation', 'schedule_change', 'broadcast', 'code', 'password');
ALTER TABLE "notifications"
  ALTER COLUMN "kind" TYPE "notifications_kind_enum" USING "kind"::text::"notifications_kind_enum";
DROP TYPE "notifications_kind_enum_old";
ALTER TABLE "notifications" ADD CONSTRAINT "CHK_notifications_message"
  CHECK (("kind" IN ('code', 'password')) = ("message" IS NULL));

COMMIT;
