-- Reverses prisma/migrations/20261221140000_f44_notifications.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F44;
--   2. run this script against the database (it stops while any message is still pending,
--      since it would never be sent; sent and failed records are dropped with the tables);
--   3. npx prisma migrate resolve --rolled-back 20261221140000_f44_notifications

DO $$
DECLARE
  pending int;
BEGIN
  SELECT count(*) INTO pending FROM "notifications" WHERE "status" = 'pending';
  IF pending > 0 THEN
    RAISE EXCEPTION 'F44 rollback: % SMS message(s) are still waiting to be sent.', pending
      USING ERRCODE = 'object_in_use';
  END IF;
END $$;

BEGIN;

DROP TABLE IF EXISTS "notifications";
DROP TABLE IF EXISTS "broadcasts";
DROP TYPE IF EXISTS "broadcasts_segment_enum";
DROP TYPE IF EXISTS "notifications_status_enum";
DROP TYPE IF EXISTS "notifications_kind_enum";

COMMIT;
