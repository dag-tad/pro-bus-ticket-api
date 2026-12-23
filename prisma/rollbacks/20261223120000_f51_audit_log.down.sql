-- Reverses prisma/migrations/20261223120000_f51_audit_log.
-- This DELETES THE AUDIT LOG AND ALL ITS ENTRIES: export the table first if they are needed.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without the audit log;
--   2. run this script against the database;
--   3. npx prisma migrate resolve --rolled-back 20261223120000_f51_audit_log

BEGIN;

DROP TABLE IF EXISTS "audit_logs";
DROP FUNCTION IF EXISTS "audit_logs_append_only"();

COMMIT;
