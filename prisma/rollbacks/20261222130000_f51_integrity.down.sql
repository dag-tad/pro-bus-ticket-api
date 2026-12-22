-- Reverses prisma/migrations/20261222130000_f51_integrity.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F51;
--   2. run this script against the database. No data is lost: the four columns go back to
--      text with the same values;
--   3. npx prisma migrate resolve --rolled-back 20261222130000_f51_integrity

BEGIN;

ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "CHK_users_company";
ALTER TABLE "cancellation_policy_tiers" DROP CONSTRAINT IF EXISTS "CHK_cancellation_policy_tiers_values";
ALTER TABLE "routes" DROP CONSTRAINT IF EXISTS "CHK_routes_money";
ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "CHK_trips_money";
ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "CHK_refunds_money";
ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "CHK_payments_money";
ALTER TABLE "booking_passengers" DROP CONSTRAINT IF EXISTS "CHK_booking_passengers_money";
ALTER TABLE "bookings" DROP CONSTRAINT IF EXISTS "CHK_bookings_money";

DROP INDEX IF EXISTS "IDX_refunds_paymentId";
DROP INDEX IF EXISTS "IDX_payments_companyId";
DROP INDEX IF EXISTS "IDX_payments_payerId";
DROP INDEX IF EXISTS "IDX_bookings_cancellationPolicyId";

ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "FK_refunds_paymentId";
ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "FK_payments_companyId";
ALTER TABLE "payments" DROP CONSTRAINT IF EXISTS "FK_payments_payerId";
ALTER TABLE "bookings" DROP CONSTRAINT IF EXISTS "FK_bookings_cancellationPolicyId";

ALTER TABLE "refunds" ALTER COLUMN "paymentId" TYPE VARCHAR USING "paymentId"::text;
ALTER TABLE "payments" ALTER COLUMN "companyId" TYPE VARCHAR USING "companyId"::text;
ALTER TABLE "payments" ALTER COLUMN "payerId" TYPE VARCHAR USING "payerId"::text;
ALTER TABLE "bookings" ALTER COLUMN "cancellationPolicyId" TYPE VARCHAR USING "cancellationPolicyId"::text;

COMMIT;
