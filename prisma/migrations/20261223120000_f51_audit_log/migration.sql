-- F51 part 2: the audit log (decisions 2026-12-23).
--   audit_logs              one row per admin, money, boarding or trip action, written by the
--                           application in the same transaction as the action. Ids, amounts and
--                           statuses only; no names or phone numbers. No foreign keys: an entry
--                           neither blocks nor loses a row deleted by hand.
--   TRG_audit_logs_append_only
--                           UPDATE and DELETE are refused: entries are only ever added.
-- Rollback: prisma/rollbacks/20261223120000_f51_audit_log.down.sql (drops the log and its
-- entries).

DO $$
BEGIN
  IF to_regclass('public.audit_logs') IS NOT NULL THEN
    RAISE EXCEPTION 'F51: table "audit_logs" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_table';
  END IF;
END $$;

BEGIN;

CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actorId" UUID,
    "actorRole" VARCHAR(32),
    "action" VARCHAR(64) NOT NULL,
    "entityType" VARCHAR(32) NOT NULL,
    "entityId" UUID NOT NULL,
    "companyId" UUID,
    "details" JSONB,
    CONSTRAINT "PK_audit_logs" PRIMARY KEY ("id")
);

CREATE INDEX "IDX_audit_logs_company_createdAt" ON "audit_logs"("companyId", "createdAt" DESC);
CREATE INDEX "IDX_audit_logs_entity" ON "audit_logs"("entityType", "entityId");
CREATE INDEX "IDX_audit_logs_createdAt" ON "audit_logs"("createdAt" DESC);

CREATE FUNCTION "audit_logs_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$fn$;

CREATE TRIGGER "TRG_audit_logs_append_only"
  BEFORE UPDATE OR DELETE ON "audit_logs"
  FOR EACH ROW EXECUTE FUNCTION "audit_logs_append_only"();

COMMIT;
