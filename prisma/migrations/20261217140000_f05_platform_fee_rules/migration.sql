-- F05: passenger service fees in platform_fees (decision 2026-12-17: configurable
-- by the platform admin). At most one enabled fee per scope (one global, one per
-- company), and values that make sense for their type.
-- Rollback: prisma/rollbacks/20261217140000_f05_platform_fee_rules.down.sql
--
-- The check stops the migration with a message before anything changes; the DDL
-- runs in an explicit transaction (prisma migrate deploy runs statements one by one).

DO $$
DECLARE
  bad_values int;
  scopes_with_several_enabled int;
BEGIN
  SELECT count(*) INTO bad_values
  FROM platform_fees
  WHERE value < 0 OR (type = 'percentage' AND value > 100);
  IF bad_values > 0 THEN
    RAISE EXCEPTION 'F05: % platform fee(s) have a negative value or a percentage above 100. Fix them first.',
      bad_values
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT count(*) INTO scopes_with_several_enabled
  FROM (SELECT 1 FROM platform_fees WHERE enabled
        GROUP BY "companyId" HAVING count(*) > 1) duplicates;
  IF scopes_with_several_enabled > 0 THEN
    RAISE EXCEPTION 'F05: % scope(s) have more than one enabled platform fee. Disable the extra ones first.',
      scopes_with_several_enabled
      USING ERRCODE = 'unique_violation';
  END IF;
END $$;

BEGIN;

ALTER TABLE "platform_fees"
  ADD CONSTRAINT "CHK_platform_fees_value" CHECK (
    value >= 0 AND (type <> 'percentage' OR value <= 100)
  );

-- One enabled global fee.
CREATE UNIQUE INDEX "UQ_platform_fees_enabled_global"
  ON "platform_fees" ((true))
  WHERE enabled AND "companyId" IS NULL;

-- One enabled fee per company.
CREATE UNIQUE INDEX "UQ_platform_fees_enabled_company"
  ON "platform_fees" ("companyId")
  WHERE enabled AND "companyId" IS NOT NULL;

COMMIT;
