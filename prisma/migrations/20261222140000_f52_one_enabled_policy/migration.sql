-- F52: at most one enabled cancellation policy per company (SRD TC10, BR13; decisions
-- 2026-12-22). A new policy, or a new version of the enabled one, disables the previous one
-- in the same transaction; the index stops two concurrent saves from leaving two enabled.
-- Rollback: prisma/rollbacks/20261222140000_f52_one_enabled_policy.down.sql
--
-- The check stops the migration with a message before anything changes; the DDL
-- runs in an explicit transaction (prisma migrate deploy runs statements one by one).

DO $$
DECLARE
  companies_with_several int;
BEGIN
  SELECT count(*) INTO companies_with_several
  FROM (SELECT 1 FROM cancellation_policies WHERE enabled
        GROUP BY "companyId" HAVING count(*) > 1) duplicates;
  IF companies_with_several > 0 THEN
    RAISE EXCEPTION 'F52: % compan(y/ies) have more than one enabled cancellation policy. Disable all but the newest first.',
      companies_with_several
      USING ERRCODE = 'unique_violation';
  END IF;
END $$;

BEGIN;

CREATE UNIQUE INDEX "UQ_cancellation_policies_enabled_company"
  ON "cancellation_policies" ("companyId")
  WHERE enabled;

COMMIT;
