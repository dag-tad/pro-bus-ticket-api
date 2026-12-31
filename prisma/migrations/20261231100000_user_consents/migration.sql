-- User consents (decisions 2026-12-31): what a user agreed to at sign-up, kept as
-- history (rows are only added, never changed).
--   user_consents   one row per consent: the kind (booking_terms or
--                   sms_notifications), the terms version, where it was given
--                   (web or mobile) and when.
-- Existing users get no rows: they signed up before consent was recorded.
-- No data is changed. Rollback: prisma/rollbacks/20261231100000_user_consents.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF to_regclass('public.user_consents') IS NOT NULL THEN
    RAISE EXCEPTION 'User consents: the user_consents table already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_table';
  END IF;
END $$;

BEGIN;

CREATE TABLE "user_consents" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "userId" UUID NOT NULL,
    "kind" VARCHAR(32) NOT NULL,
    "version" VARCHAR(32) NOT NULL,
    "channel" VARCHAR(16) NOT NULL,
    "acceptedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_user_consents" PRIMARY KEY ("id"),
    CONSTRAINT "CHK_user_consents_kind" CHECK ("kind" IN ('booking_terms', 'sms_notifications')),
    CONSTRAINT "CHK_user_consents_channel" CHECK ("channel" IN ('web', 'mobile'))
);

CREATE INDEX "IDX_user_consents_user_kind" ON "user_consents"("userId", "kind", "acceptedAt");

ALTER TABLE "user_consents" ADD CONSTRAINT "FK_user_consents_userId"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

COMMIT;
