-- Driver app (decisions 2026-12-31): the crew records the real departure of a
-- trip ("Start departure") before marking it arrived.
--   trips."departedAt"    when the departure was started
--   trips."departedById"  the crew member (or company admin) who started it
-- Both are nullable with no default: existing trips get NULL. No data is changed.
-- Rollback: prisma/rollbacks/20261231120000_trip_departure.down.sql
--
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

BEGIN;

ALTER TABLE "trips" ADD COLUMN "departedAt" TIMESTAMPTZ(6);
ALTER TABLE "trips" ADD COLUMN "departedById" UUID;

ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_departedById"
  FOREIGN KEY ("departedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

COMMIT;
