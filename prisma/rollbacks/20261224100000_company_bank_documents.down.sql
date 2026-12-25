-- Reverses prisma/migrations/20261224100000_company_bank_documents.
-- Drops the companies' bank details and the documents' descriptions: export them first if
-- they must be kept. Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without this migration's schema changes;
--   2. run this script against the database;
--   3. npx prisma migrate resolve --rolled-back 20261224100000_company_bank_documents

BEGIN;

ALTER TABLE "company_documents" DROP COLUMN IF EXISTS "description";

ALTER TABLE "transport_companies" DROP CONSTRAINT IF EXISTS "CHK_transport_companies_bank_complete";
ALTER TABLE "transport_companies"
  DROP COLUMN IF EXISTS "bankAccountHolder",
  DROP COLUMN IF EXISTS "bankAccountNumber",
  DROP COLUMN IF EXISTS "bankName";

COMMIT;
