-- Reverses prisma/migrations/20261221150000_f45_ratings.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F45;
--   2. run this script against the database. It stops while any review is hidden (dropping
--      the columns would publish it again) or any rating prompt SMS is recorded (the enum
--      value cannot be removed while used). Who wrote each reply is dropped; the reply stays.
--      Rating requests and ratings stay (the tables predate F45);
--   3. npx prisma migrate resolve --rolled-back 20261221150000_f45_ratings

DO $$
DECLARE
  hidden int;
  prompts int;
BEGIN
  SELECT count(*) INTO hidden FROM "company_ratings" WHERE "hiddenAt" IS NOT NULL;
  IF hidden > 0 THEN
    RAISE EXCEPTION 'F45 rollback: % review(s) are hidden; rolling back would show them again.', hidden
      USING ERRCODE = 'object_in_use';
  END IF;
  SELECT count(*) INTO prompts FROM "notifications" WHERE "kind" = 'rating';
  IF prompts > 0 THEN
    RAISE EXCEPTION 'F45 rollback: % rating prompt SMS record(s) exist; delete them first if they may go.', prompts
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

ALTER TABLE "company_ratings" DROP CONSTRAINT IF EXISTS "CHK_company_ratings_hidden";
ALTER TABLE "company_ratings" DROP CONSTRAINT IF EXISTS "CHK_company_ratings_response";
ALTER TABLE "company_ratings" DROP CONSTRAINT IF EXISTS "CHK_company_ratings_rating";
ALTER TABLE "company_ratings" DROP CONSTRAINT IF EXISTS "FK_company_ratings_hiddenById";
ALTER TABLE "company_ratings" DROP CONSTRAINT IF EXISTS "FK_company_ratings_respondedById";
ALTER TABLE "company_ratings" DROP COLUMN IF EXISTS "hiddenReason";
ALTER TABLE "company_ratings" DROP COLUMN IF EXISTS "hiddenById";
ALTER TABLE "company_ratings" DROP COLUMN IF EXISTS "hiddenAt";
ALTER TABLE "company_ratings" DROP COLUMN IF EXISTS "respondedById";

ALTER TYPE "notifications_kind_enum" RENAME TO "notifications_kind_enum_f45";
CREATE TYPE "notifications_kind_enum" AS ENUM ('booking', 'cancellation', 'schedule_change', 'broadcast', 'code', 'password');
ALTER TABLE "notifications" DROP CONSTRAINT "CHK_notifications_message";
ALTER TABLE "notifications" ALTER COLUMN "kind" TYPE "notifications_kind_enum" USING "kind"::text::"notifications_kind_enum";
ALTER TABLE "notifications" ADD CONSTRAINT "CHK_notifications_message"
  CHECK (("kind" IN ('code', 'password')) = ("message" IS NULL));
DROP TYPE "notifications_kind_enum_f45";

COMMIT;
