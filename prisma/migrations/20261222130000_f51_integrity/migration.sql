-- F51: missing foreign keys and checks (CLAUDE.md §11; decisions 2026-12-22).
--   bookings."cancellationPolicyId", payments."payerId", payments."companyId",
--   refunds."paymentId"      text columns become UUID with a foreign key (no cascade):
--                            the booking's policy (BR13), the payer (PB13), the company the
--                            payment is for, and the payment a refund returns.
--   CHK_*_money              money amounts are never negative; a refund is never more than
--                            what it refunds, and the service fee refunded never more than
--                            the refund.
--   CHK_cancellation_policy_tiers_values
--                            a refund percentage is 0-100 and the hours before departure >= 0.
--   CHK_users_company        a COMPANY_ADMIN always has a company; a SUPER_ADMIN never does.
-- Payout and subscription tables are left as they are (payouts and subscriptions are out of
-- scope, user decisions).
-- Rollback: prisma/rollbacks/20261222130000_f51_integrity.down.sql
--
-- The preflight refuses, listing every rule existing rows break, rather than changing data.
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
DECLARE
  uuid_re CONSTANT text := '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$';
  problems text[] := '{}';
  n bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_payments_payerId') THEN
    RAISE EXCEPTION 'F51: constraint "FK_payments_payerId" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_object';
  END IF;

  SELECT count(*) INTO n FROM "bookings" b
  WHERE b."cancellationPolicyId" IS NOT NULL
    AND (b."cancellationPolicyId" !~* uuid_re
         OR NOT EXISTS (SELECT 1 FROM "cancellation_policies" c WHERE c.id::text = lower(b."cancellationPolicyId")));
  IF n > 0 THEN problems := problems || format('%s booking(s) name a cancellation policy that does not exist', n); END IF;

  SELECT count(*) INTO n FROM "payments" p
  WHERE p."payerId" !~* uuid_re OR NOT EXISTS (SELECT 1 FROM "users" u WHERE u.id::text = lower(p."payerId"));
  IF n > 0 THEN problems := problems || format('%s payment(s) name a payer who is not a user', n); END IF;

  SELECT count(*) INTO n FROM "payments" p
  WHERE p."companyId" !~* uuid_re OR NOT EXISTS (SELECT 1 FROM "transport_companies" c WHERE c.id::text = lower(p."companyId"));
  IF n > 0 THEN problems := problems || format('%s payment(s) name a company that does not exist', n); END IF;

  SELECT count(*) INTO n FROM "refunds" r
  WHERE r."paymentId" IS NOT NULL
    AND (r."paymentId" !~* uuid_re OR NOT EXISTS (SELECT 1 FROM "payments" p WHERE p.id::text = lower(r."paymentId")));
  IF n > 0 THEN problems := problems || format('%s refund(s) name a payment that does not exist', n); END IF;

  SELECT count(*) INTO n FROM "bookings"
  WHERE fare < 0 OR "platformFee" < 0 OR "totalAmount" < 0
     OR "refundAmount" < 0 OR "refundAmount" > "totalAmount";
  IF n > 0 THEN problems := problems || format('%s booking(s) have a negative amount or a refund above the total', n); END IF;

  SELECT count(*) INTO n FROM "booking_passengers" WHERE "platformFee" < 0 OR "totalAmount" < 0;
  IF n > 0 THEN problems := problems || format('%s booked passenger(s) have a negative amount', n); END IF;

  SELECT count(*) INTO n FROM "payments"
  WHERE amount < 0 OR "platformFee" < 0 OR "gatewayFee" < 0 OR "netAmount" < 0
     OR "refundAmount" < 0 OR "refundAmount" > amount;
  IF n > 0 THEN problems := problems || format('%s payment(s) have a negative amount or a refund above the amount', n); END IF;

  SELECT count(*) INTO n FROM "refunds"
  WHERE "originalAmount" < 0 OR "refundAmount" < 0 OR "refundAmount" > "originalAmount"
     OR "platformFeeRefunded" < 0 OR "platformFeeRefunded" > "refundAmount";
  IF n > 0 THEN problems := problems || format('%s refund(s) have a negative amount or refund more than they should', n); END IF;

  SELECT count(*) INTO n FROM "trips" WHERE "baseFare" < 0 OR "currentFare" < 0;
  IF n > 0 THEN problems := problems || format('%s trip(s) have a negative fare', n); END IF;

  SELECT count(*) INTO n FROM "routes" WHERE price < 0;
  IF n > 0 THEN problems := problems || format('%s route(s) have a negative price', n); END IF;

  SELECT count(*) INTO n FROM "cancellation_policy_tiers"
  WHERE "refundPercentage" < 0 OR "refundPercentage" > 100 OR "hoursBeforeDeparture" < 0;
  IF n > 0 THEN problems := problems || format('%s cancellation tier(s) have a refund percentage outside 0-100 or negative hours', n); END IF;

  SELECT count(*) INTO n FROM "users"
  WHERE (role = 'COMPANY_ADMIN' AND "companyId" IS NULL) OR (role = 'SUPER_ADMIN' AND "companyId" IS NOT NULL);
  IF n > 0 THEN problems := problems || format('%s user(s) are a company admin without a company or a super admin with one', n); END IF;

  IF cardinality(problems) > 0 THEN
    RAISE EXCEPTION 'F51: existing rows break the new rules: %. Correct them before running this migration.',
      array_to_string(problems, '; ')
      USING ERRCODE = 'check_violation';
  END IF;
END $$;

BEGIN;

ALTER TABLE "bookings" ALTER COLUMN "cancellationPolicyId" TYPE UUID USING "cancellationPolicyId"::uuid;
ALTER TABLE "payments" ALTER COLUMN "payerId" TYPE UUID USING "payerId"::uuid;
ALTER TABLE "payments" ALTER COLUMN "companyId" TYPE UUID USING "companyId"::uuid;
ALTER TABLE "refunds" ALTER COLUMN "paymentId" TYPE UUID USING "paymentId"::uuid;

ALTER TABLE "bookings" ADD CONSTRAINT "FK_bookings_cancellationPolicyId" FOREIGN KEY ("cancellationPolicyId") REFERENCES "cancellation_policies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "payments" ADD CONSTRAINT "FK_payments_payerId" FOREIGN KEY ("payerId") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "payments" ADD CONSTRAINT "FK_payments_companyId" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "refunds" ADD CONSTRAINT "FK_refunds_paymentId" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

CREATE INDEX "IDX_bookings_cancellationPolicyId" ON "bookings"("cancellationPolicyId");
CREATE INDEX "IDX_payments_payerId" ON "payments"("payerId");
CREATE INDEX "IDX_payments_companyId" ON "payments"("companyId");
CREATE INDEX "IDX_refunds_paymentId" ON "refunds"("paymentId");

ALTER TABLE "bookings" ADD CONSTRAINT "CHK_bookings_money" CHECK (
  fare >= 0 AND "platformFee" >= 0 AND "totalAmount" >= 0
  AND ("refundAmount" IS NULL OR ("refundAmount" >= 0 AND "refundAmount" <= "totalAmount")));
ALTER TABLE "booking_passengers" ADD CONSTRAINT "CHK_booking_passengers_money" CHECK (
  "platformFee" >= 0 AND "totalAmount" >= 0);
ALTER TABLE "payments" ADD CONSTRAINT "CHK_payments_money" CHECK (
  amount >= 0 AND "platformFee" >= 0 AND "gatewayFee" >= 0 AND "netAmount" >= 0
  AND ("refundAmount" IS NULL OR ("refundAmount" >= 0 AND "refundAmount" <= amount)));
ALTER TABLE "refunds" ADD CONSTRAINT "CHK_refunds_money" CHECK (
  "originalAmount" >= 0 AND "refundAmount" >= 0 AND "refundAmount" <= "originalAmount"
  AND "platformFeeRefunded" >= 0 AND "platformFeeRefunded" <= "refundAmount");
ALTER TABLE "trips" ADD CONSTRAINT "CHK_trips_money" CHECK ("baseFare" >= 0 AND "currentFare" >= 0);
ALTER TABLE "routes" ADD CONSTRAINT "CHK_routes_money" CHECK (price >= 0);
ALTER TABLE "cancellation_policy_tiers" ADD CONSTRAINT "CHK_cancellation_policy_tiers_values" CHECK (
  "refundPercentage" >= 0 AND "refundPercentage" <= 100 AND "hoursBeforeDeparture" >= 0);
ALTER TABLE "users" ADD CONSTRAINT "CHK_users_company" CHECK (
  (role <> 'COMPANY_ADMIN' OR "companyId" IS NOT NULL) AND (role <> 'SUPER_ADMIN' OR "companyId" IS NULL));

COMMIT;
