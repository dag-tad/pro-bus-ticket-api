-- F36: one time convention (Q19, decisions 2026-12-19).
--   Every `timestamp` (without time zone) column becomes `timestamptz`: 53 columns.
--   The app wrote UTC wall-clock times into them (the server runs in UTC), so each
--   keeps its instant (AT TIME ZONE 'UTC'), except:
--   trips."departureTime"/"arrivalTime": the company typed Ethiopian time and it was
--   stored as if it were UTC (a typed 08:00 became 08:00 UTC = 11:00 in Addis Ababa).
--   They are read as Africa/Addis_Ababa wall-clock times: 3 hours earlier as instants.
-- Rollback: prisma/rollbacks/20261220120000_f36_timestamptz.down.sql
--
-- Each ALTER rewrites its table under an ACCESS EXCLUSIVE lock: run it in a quiet
-- window. The DDL runs in an explicit transaction because `prisma migrate deploy`
-- runs statements one by one.

DO $$
DECLARE
  remaining int;
BEGIN
  -- Running twice would shift the trips twice.
  SELECT count(*) INTO remaining FROM information_schema.columns
  WHERE table_schema = current_schema()
    AND (table_name, column_name) IN (('buses','createdAt'), ('buses','updatedAt'), ('cancellation_policies','createdAt'), ('cancellation_policies','updatedAt'), ('cities','updatedAt'), ('company_documents','createdAt'), ('company_documents','updatedAt'), ('company_payouts','periodStart'), ('company_payouts','periodEnd'), ('company_payouts','processedAt'), ('company_payouts','createdAt'), ('company_payouts','updatedAt'), ('company_ratings','respondedAt'), ('company_ratings','createdAt'), ('company_subscriptions','startDate'), ('company_subscriptions','endDate'), ('company_subscriptions','cancelledAt'), ('company_subscriptions','createdAt'), ('company_subscriptions','updatedAt'), ('driver_bus','createdAt'), ('driver_bus','updatedAt'), ('drivers','drivingLicensIssuedOn'), ('drivers','drivingLicenseExpresOn'), ('drivers','createdAt'), ('drivers','updatedAt'), ('passengers','createdAt'), ('passengers','updatedAt'), ('payments','paymentInitiatedAt'), ('payments','paymentCompletedAt'), ('payments','paymentFailedAt'), ('payments','refundProcessedAt'), ('payments','settledAt'), ('payments','createdAt'), ('payments','updatedAt'), ('refunds','approvedAt'), ('refunds','processedAt'), ('refunds','createdAt'), ('refunds','updatedAt'), ('terminals','createdAt'), ('terminals','updatedAt'), ('transport_companies','createdAt'), ('transport_companies','approvedAt'), ('transport_companies','subscriptionStartDate'), ('transport_companies','subscriptionEndDate'), ('transport_companies','updatedAt'), ('transport_companies','lastActiveAt'), ('trip_seats','expiresAt'), ('trip_seats','createdAt'), ('trip_seats','updatedAt'), ('trips','departureTime'), ('trips','arrivalTime'), ('trips','createdAt'), ('trips','updatedAt'))
    AND data_type = 'timestamp without time zone';
  IF remaining <> 53 THEN
    RAISE EXCEPTION 'F36: % of the 53 columns are still timestamp without time zone. Check the database before running this migration.', remaining
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

BEGIN;

ALTER TABLE "buses"
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "cancellation_policies"
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "cities"
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "company_documents"
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "company_payouts"
  ALTER COLUMN "periodStart" TYPE TIMESTAMPTZ(6) USING "periodStart" AT TIME ZONE 'UTC',
  ALTER COLUMN "periodEnd" TYPE TIMESTAMPTZ(6) USING "periodEnd" AT TIME ZONE 'UTC',
  ALTER COLUMN "processedAt" TYPE TIMESTAMPTZ(6) USING "processedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "company_ratings"
  ALTER COLUMN "respondedAt" TYPE TIMESTAMPTZ(6) USING "respondedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC';

ALTER TABLE "company_subscriptions"
  ALTER COLUMN "startDate" TYPE TIMESTAMPTZ(6) USING "startDate" AT TIME ZONE 'UTC',
  ALTER COLUMN "endDate" TYPE TIMESTAMPTZ(6) USING "endDate" AT TIME ZONE 'UTC',
  ALTER COLUMN "cancelledAt" TYPE TIMESTAMPTZ(6) USING "cancelledAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "driver_bus"
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "drivers"
  ALTER COLUMN "drivingLicensIssuedOn" TYPE TIMESTAMPTZ(6) USING "drivingLicensIssuedOn" AT TIME ZONE 'UTC',
  ALTER COLUMN "drivingLicenseExpresOn" TYPE TIMESTAMPTZ(6) USING "drivingLicenseExpresOn" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "passengers"
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "payments"
  ALTER COLUMN "paymentInitiatedAt" TYPE TIMESTAMPTZ(6) USING "paymentInitiatedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "paymentCompletedAt" TYPE TIMESTAMPTZ(6) USING "paymentCompletedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "paymentFailedAt" TYPE TIMESTAMPTZ(6) USING "paymentFailedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "refundProcessedAt" TYPE TIMESTAMPTZ(6) USING "refundProcessedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "settledAt" TYPE TIMESTAMPTZ(6) USING "settledAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "refunds"
  ALTER COLUMN "approvedAt" TYPE TIMESTAMPTZ(6) USING "approvedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "processedAt" TYPE TIMESTAMPTZ(6) USING "processedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "terminals"
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "transport_companies"
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "approvedAt" TYPE TIMESTAMPTZ(6) USING "approvedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "subscriptionStartDate" TYPE TIMESTAMPTZ(6) USING "subscriptionStartDate" AT TIME ZONE 'UTC',
  ALTER COLUMN "subscriptionEndDate" TYPE TIMESTAMPTZ(6) USING "subscriptionEndDate" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "lastActiveAt" TYPE TIMESTAMPTZ(6) USING "lastActiveAt" AT TIME ZONE 'UTC';

ALTER TABLE "trip_seats"
  ALTER COLUMN "expiresAt" TYPE TIMESTAMPTZ(6) USING "expiresAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

ALTER TABLE "trips"
  ALTER COLUMN "departureTime" TYPE TIMESTAMPTZ(6) USING "departureTime" AT TIME ZONE 'Africa/Addis_Ababa',
  ALTER COLUMN "arrivalTime" TYPE TIMESTAMPTZ(6) USING "arrivalTime" AT TIME ZONE 'Africa/Addis_Ababa',
  ALTER COLUMN "createdAt" TYPE TIMESTAMPTZ(6) USING "createdAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "updatedAt" TYPE TIMESTAMPTZ(6) USING "updatedAt" AT TIME ZONE 'UTC';

COMMIT;
