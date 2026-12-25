-- Company registration (decisions 2026-12-24).
--   transport_companies.bankName, bankAccountNumber, bankAccountHolder
--                           where the company is paid. Optional: the super admin or the
--                           company admin adds them later. All three or none (checked by
--                           the application and by CHK_transport_companies_bank_complete).
--   company_documents.description
--                           what an uploaded verification document is, as the admin wrote it.
-- Only adds nullable columns; no data changes.
-- Rollback: prisma/rollbacks/20261224100000_company_bank_documents.down.sql

BEGIN;

ALTER TABLE "transport_companies"
  ADD COLUMN "bankName" VARCHAR(64),
  ADD COLUMN "bankAccountNumber" VARCHAR(32),
  ADD COLUMN "bankAccountHolder" VARCHAR(128);

ALTER TABLE "transport_companies"
  ADD CONSTRAINT "CHK_transport_companies_bank_complete" CHECK (
    ("bankName" IS NULL AND "bankAccountNumber" IS NULL AND "bankAccountHolder" IS NULL)
    OR ("bankName" IS NOT NULL AND "bankAccountNumber" IS NOT NULL AND "bankAccountHolder" IS NOT NULL)
  );

ALTER TABLE "company_documents" ADD COLUMN "description" TEXT;

COMMIT;
