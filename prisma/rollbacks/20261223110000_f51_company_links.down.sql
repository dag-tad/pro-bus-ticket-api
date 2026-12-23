-- Reverses prisma/migrations/20261223110000_f51_company_links (no data changes).
-- Prisma does not run down migrations. To roll back by hand:
--   1. deploy application code without this migration's schema changes;
--   2. run this script against the database;
--   3. npx prisma migrate resolve --rolled-back 20261223110000_f51_company_links

BEGIN;

ALTER TABLE "booking_passengers" DROP CONSTRAINT IF EXISTS "FK_89cc361c56db5ac3af384794cc9";
ALTER TABLE "booking_passengers" ADD CONSTRAINT "FK_89cc361c56db5ac3af384794cc9" FOREIGN KEY ("bookingId")
  REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "FK_trips_route_company";
ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "FK_trips_bus_company";
ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "FK_trips_driver_company";
ALTER TABLE "trips" DROP CONSTRAINT IF EXISTS "FK_trips_conductor_company";

ALTER TABLE "trips" ADD CONSTRAINT "FK_3fcad6442389eeb7aea5f1f25a8" FOREIGN KEY ("routeId")
  REFERENCES "routes"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "trips" ADD CONSTRAINT "FK_5cb200e0bc5828053dd3d60cfd8" FOREIGN KEY ("busId")
  REFERENCES "buses"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "trips" ADD CONSTRAINT "FK_fc5a8911f85074a660a4304baa1" FOREIGN KEY ("driverId")
  REFERENCES "drivers"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_conductorId" FOREIGN KEY ("conductorId")
  REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

DROP INDEX IF EXISTS "UQ_buses_id_company";
DROP INDEX IF EXISTS "UQ_drivers_id_company";
DROP INDEX IF EXISTS "UQ_routes_id_company";
DROP INDEX IF EXISTS "UQ_users_id_company";

COMMIT;
