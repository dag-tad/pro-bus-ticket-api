-- Reverses prisma/migrations/20261220120000_f36_timestamptz.
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without F36;
--   2. run this script against the database;
--   3. npx prisma migrate resolve --rolled-back 20261220120000_f36_timestamptz
--
-- No data is lost: every column goes back to the UTC wall-clock time, and
-- trips."departureTime"/"arrivalTime" back to the Ethiopian wall-clock time
-- (3 hours later as UTC), which is how the code before F36 reads them.

DO $$
DECLARE
  converted int;
BEGIN
  SELECT count(*) INTO converted FROM information_schema.columns
  WHERE table_schema = current_schema()
    AND (table_name, column_name) IN (('buses','createdAt'), ('buses','updatedAt'), ('cancellation_policies','createdAt'), ('cancellation_policies','updatedAt'), ('cities','updatedAt'), ('company_documents','createdAt'), ('company_documents','updatedAt'), ('company_payouts','periodStart'), ('company_payouts','periodEnd'), ('company_payouts','processedAt'), ('company_payouts','createdAt'), ('company_payouts','updatedAt'), ('company_ratings','respondedAt'), ('company_ratings','createdAt'), ('company_subscriptions','startDate'), ('company_subscriptions','endDate'), ('company_subscriptions','cancelledAt'), ('company_subscriptions','createdAt'), ('company_subscriptions','updatedAt'), ('driver_bus','createdAt'), ('driver_bus','updatedAt'), ('drivers','drivingLicensIssuedOn'), ('drivers','drivingLicenseExpresOn'), ('drivers','createdAt'), ('drivers','updatedAt'), ('passengers','createdAt'), ('passengers','updatedAt'), ('payments','paymentInitiatedAt'), ('payments','paymentCompletedAt'), ('payments','paymentFailedAt'), ('payments','refundProcessedAt'), ('payments','settledAt'), ('payments','createdAt'), ('payments','updatedAt'), ('refunds','approvedAt'), ('refunds','processedAt'), ('refunds','createdAt'), ('refunds','updatedAt'), ('terminals','createdAt'), ('terminals','updatedAt'), ('transport_companies','createdAt'), ('transport_companies','approvedAt'), ('transport_companies','subscriptionStartDate'), ('transport_companies','subscriptionEndDate'), ('transport_companies','updatedAt'), ('transport_companies','lastActiveAt'), ('trip_seats','expiresAt'), ('trip_seats','createdAt'), ('trip_seats','updatedAt'), ('trips','departureTime'), ('trips','arrivalTime'), ('trips','createdAt'), ('trips','updatedAt'))
    AND data_type = 'timestamp with time zone';
  IF converted <> 53 THEN
    RAISE EXCEPTION 'F36 rollback: only % of the 53 columns are timestamptz. Check the database before running this script.', converted
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

BEGIN;

ALTER TABLE "buses"
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "cancellation_policies"
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "cities"
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "company_documents"
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "company_payouts"
  ALTER COLUMN "periodStart" TYPE TIMESTAMP(6) USING "periodStart" AT TIME ZONE 'UTC',
  ALTER COLUMN "periodEnd" TYPE TIMESTAMP(6) USING "periodEnd" AT TIME ZONE 'UTC',
  ALTER COLUMN "processedAt" TYPE TIMESTAMP(6) USING "processedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "company_ratings"
  ALTER COLUMN "respondedAt" TYPE TIMESTAMP(6) USING "respondedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC';

ALTER TABLE "company_subscriptions"
  ALTER COLUMN "startDate" TYPE TIMESTAMP(6) USING "startDate" AT TIME ZONE 'UTC',
  ALTER COLUMN "endDate" TYPE TIMESTAMP(6) USING "endDate" AT TIME ZONE 'UTC',
  ALTER COLUMN "cancelledAt" TYPE TIMESTAMP(6) USING "cancelledAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "driver_bus"
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "drivers"
  ALTER COLUMN "drivingLicensIssuedOn" TYPE TIMESTAMP(6) USING "drivingLicensIssuedOn" AT TIME ZONE 'UTC',
  ALTER COLUMN "drivingLicenseExpresOn" TYPE TIMESTAMP(6) USING "drivingLicenseExpresOn" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "passengers"
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "payments"
  ALTER COLUMN "paymentInitiatedAt" TYPE TIMESTAMP(6) USING "paymentInitiatedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "paymentCompletedAt" TYPE TIMESTAMP(6) USING "paymentCompletedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "paymentFailedAt" TYPE TIMESTAMP(6) USING "paymentFailedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "refundProcessedAt" TYPE TIMESTAMP(6) USING "refundProcessedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "settledAt" TYPE TIMESTAMP(6) USING "settledAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "refunds"
  ALTER COLUMN "approvedAt" TYPE TIMESTAMP(6) USING "approvedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "processedAt" TYPE TIMESTAMP(6) USING "processedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "terminals"
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "transport_companies"
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "approvedAt" TYPE TIMESTAMP(6) USING "approvedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "subscriptionStartDate" TYPE TIMESTAMP(6) USING "subscriptionStartDate" AT TIME ZONE 'UTC',
  ALTER COLUMN "subscriptionEndDate" TYPE TIMESTAMP(6) USING "subscriptionEndDate" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "lastActiveAt" TYPE TIMESTAMP(6) USING "lastActiveAt" AT TIME ZONE 'UTC';

ALTER TABLE "trip_seats"
  ALTER COLUMN "expiresAt" TYPE TIMESTAMP(6) USING "expiresAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "trips"
  ALTER COLUMN "departureTime" TYPE TIMESTAMP(6) USING "departureTime" AT TIME ZONE 'Africa/Addis_Ababa',
  ALTER COLUMN "arrivalTime" TYPE TIMESTAMP(6) USING "arrivalTime" AT TIME ZONE 'Africa/Addis_Ababa',
  ALTER COLUMN "createdAt" TYPE TIMESTAMP(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMP(6) USING "updatedAt" AT TIME ZONE 'UTC';

COMMIT;
