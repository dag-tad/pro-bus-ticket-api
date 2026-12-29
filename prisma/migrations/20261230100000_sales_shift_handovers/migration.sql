-- Sales shift handovers (decisions 2026-12-29): a sales person closes their day at the
-- counter and hands over the cash drawer.
--   sales_shift_handovers   one row per seller per Ethiopian calendar day: the opening
--                           float the seller entered, the day's cash sales and cash
--                           refunds paid out (a snapshot at closing), the expected cash,
--                           the counted cash, the variance and an optional note.
-- No data is changed. Rollback: prisma/rollbacks/20261230100000_sales_shift_handovers.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF to_regclass('public.sales_shift_handovers') IS NOT NULL THEN
    RAISE EXCEPTION 'Sales shift handovers: the sales_shift_handovers table already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_table';
  END IF;
END $$;

BEGIN;

CREATE TABLE "sales_shift_handovers" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "reference" VARCHAR(16) NOT NULL,
    "sellerId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "shiftDate" DATE NOT NULL,
    "openingFloat" DECIMAL(10,2) NOT NULL,
    "cashSales" DECIMAL(10,2) NOT NULL,
    "cashRefunds" DECIMAL(10,2) NOT NULL,
    "expectedCash" DECIMAL(10,2) NOT NULL,
    "countedCash" DECIMAL(10,2) NOT NULL,
    "variance" DECIMAL(10,2) NOT NULL,
    "note" VARCHAR(200),
    "closedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_sales_shift_handovers" PRIMARY KEY ("id"),
    CONSTRAINT "CHK_sales_shift_handovers_amounts" CHECK (
      "openingFloat" >= 0 AND "cashSales" >= 0 AND "cashRefunds" >= 0 AND "countedCash" >= 0
    ),
    CONSTRAINT "CHK_sales_shift_handovers_math" CHECK (
      "expectedCash" = "openingFloat" + "cashSales" - "cashRefunds"
      AND "variance" = "countedCash" - "expectedCash"
    )
);

CREATE UNIQUE INDEX "UQ_sales_shift_handovers_reference" ON "sales_shift_handovers"("reference");

-- One handover per seller per day.
CREATE UNIQUE INDEX "UQ_sales_shift_handovers_seller_day" ON "sales_shift_handovers"("sellerId", "shiftDate");

CREATE INDEX "IDX_sales_shift_handovers_company_day" ON "sales_shift_handovers"("companyId", "shiftDate");

ALTER TABLE "sales_shift_handovers" ADD CONSTRAINT "FK_sales_shift_handovers_sellerId"
  FOREIGN KEY ("sellerId") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "sales_shift_handovers" ADD CONSTRAINT "FK_sales_shift_handovers_companyId"
  FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

COMMIT;
