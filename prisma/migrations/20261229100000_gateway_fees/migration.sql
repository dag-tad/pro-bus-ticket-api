-- Gateway fees (decisions 2026-12-29): the payment gateway's processing fee, managed
-- by the platform admin, one row per rule.
--   payment_gateway_enum     the online gateways: starpay, chapa (env PAYMENT_GATEWAY).
--   gateway_fees             gateway, type (percentage of the amount paid, or fixed ETB per
--                            payment), value, description, enabled, who created and last
--                            changed it. At most one enabled fee per gateway. The fee is
--                            shown to the payer at checkout only: it is not part of the
--                            booking total, commission or payout.
--   seed                     Chapa, 2.5 percent, enabled (createdById NULL: the system),
--                            with its audit entry `gateway_fee.created`.
-- Rollback: prisma/rollbacks/20261229100000_gateway_fees.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
BEGIN
  IF to_regclass('public.gateway_fees') IS NOT NULL THEN
    RAISE EXCEPTION 'Gateway fees: the gateway_fees table already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_table';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_type WHERE typname = 'payment_gateway_enum') THEN
    RAISE EXCEPTION 'Gateway fees: the payment_gateway_enum type already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_object';
  END IF;
END $$;

BEGIN;

CREATE TYPE "payment_gateway_enum" AS ENUM ('starpay', 'chapa');

CREATE TABLE "gateway_fees" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "gateway" "payment_gateway_enum" NOT NULL,
    "type" "transport_companies_commissiontype_enum" NOT NULL,
    "value" DECIMAL(10,2) NOT NULL,
    "description" VARCHAR(500),
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "createdById" UUID,
    "updatedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_gateway_fees" PRIMARY KEY ("id"),
    CONSTRAINT "CHK_gateway_fees_value" CHECK (
      value >= 0 AND (type <> 'percentage' OR value <= 100)
    )
);

CREATE INDEX "IDX_gateway_fees_gateway_enabled" ON "gateway_fees"("gateway", "enabled");

-- One enabled fee per gateway.
CREATE UNIQUE INDEX "UQ_gateway_fees_enabled_gateway"
  ON "gateway_fees" ("gateway")
  WHERE enabled;

ALTER TABLE "gateway_fees" ADD CONSTRAINT "FK_gateway_fees_createdById"
  FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "gateway_fees" ADD CONSTRAINT "FK_gateway_fees_updatedById"
  FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- The fee Chapa charged on the first live payments (64.62 ETB on 2,584.70 ETB).
WITH seeded AS (
  INSERT INTO "gateway_fees" ("gateway", "type", "value", "description", "enabled")
  VALUES ('chapa', 'percentage', 2.50, 'Chapa processing fee', true)
  RETURNING "id", "gateway", "type", "value", "enabled"
)
INSERT INTO "audit_logs" ("actorId", "actorRole", "action", "entityType", "entityId", "companyId", "details")
SELECT NULL, NULL, 'gateway_fee.created', 'gateway_fee', "id", NULL,
       jsonb_build_object(
         'gateway', "gateway"::text,
         'type', "type"::text,
         'value', to_char("value", 'FM999999990.00'),
         'enabled', "enabled"
       )
FROM seeded;

COMMIT;
