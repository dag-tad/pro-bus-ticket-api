-- F45: passengers rate completed trips (SRD FR17, RR01–RR05, TC08, BR09; decisions 2026-12-21).
--   notifications_kind_enum + 'rating'   the rating prompt SMS sent when a trip is completed.
--   company_ratings."respondedById"      the company admin who wrote the reply.
--   company_ratings."hiddenAt", "hiddenById", "hiddenReason"
--                                        a super admin may hide an abusive review: it is then
--                                        neither shown nor counted in the company's average.
--   CHK_company_ratings_rating           a rating is a whole number from 1 to 5 (RR01).
--   CHK_company_ratings_response         a reply and its time are set together.
--   CHK_company_ratings_hidden           the hide time, admin and reason are set together.
-- rating_requests (existing, unique per trip and phone) records each prompt; its code is used once.
-- Rollback: prisma/rollbacks/20261221150000_f45_ratings.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one. ALTER TYPE ... ADD VALUE is allowed in a transaction
-- (PostgreSQL 12+) as long as the new value is not used in it.

DO $$
DECLARE
  bad int;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'company_ratings' AND column_name = 'hiddenAt') THEN
    RAISE EXCEPTION 'F45: company_ratings."hiddenAt" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_column';
  END IF;
  SELECT count(*) INTO bad FROM "company_ratings"
   WHERE "rating" NOT BETWEEN 1 AND 5 OR ("response" IS NULL) <> ("respondedAt" IS NULL);
  IF bad > 0 THEN
    RAISE EXCEPTION 'F45: % company rating(s) are outside 1–5 or have a reply without its time (or the reverse). Correct them before running this migration.', bad
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

BEGIN;

ALTER TYPE "notifications_kind_enum" ADD VALUE 'rating';

ALTER TABLE "company_ratings" ADD COLUMN "respondedById" UUID;
ALTER TABLE "company_ratings" ADD COLUMN "hiddenAt" TIMESTAMPTZ(6);
ALTER TABLE "company_ratings" ADD COLUMN "hiddenById" UUID;
ALTER TABLE "company_ratings" ADD COLUMN "hiddenReason" VARCHAR(200);

ALTER TABLE "company_ratings" ADD CONSTRAINT "FK_company_ratings_respondedById" FOREIGN KEY ("respondedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "company_ratings" ADD CONSTRAINT "FK_company_ratings_hiddenById" FOREIGN KEY ("hiddenById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "company_ratings" ADD CONSTRAINT "CHK_company_ratings_rating" CHECK ("rating" BETWEEN 1 AND 5);
ALTER TABLE "company_ratings" ADD CONSTRAINT "CHK_company_ratings_response"
  CHECK (("response" IS NULL) = ("respondedAt" IS NULL));
ALTER TABLE "company_ratings" ADD CONSTRAINT "CHK_company_ratings_hidden" CHECK (
  ("hiddenAt" IS NULL) = ("hiddenById" IS NULL)
  AND ("hiddenAt" IS NULL) = ("hiddenReason" IS NULL)
);

COMMIT;
