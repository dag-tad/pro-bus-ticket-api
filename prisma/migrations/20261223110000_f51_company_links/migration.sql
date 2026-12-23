-- F51 part 2: links that must stay inside one company, and booking history (decisions 2026-12-23).
--   FK_trips_{route,bus,driver,conductor}_company
--                         a trip's route, bus, driver and conductor belong to the trip's
--                         company: composite keys (id, "companyId") replace the single-column
--                         keys. The services already check this; the database now guarantees it.
--                         A trip without a conductor is not checked for one (MATCH SIMPLE).
--   UQ_{buses,drivers,routes,users}_id_company
--                         the unique keys those composite keys point at.
--   FK_89cc361c56db5ac3af384794cc9
--                         booking_passengers -> bookings becomes ON DELETE RESTRICT: deleting a
--                         booking by hand fails instead of silently deleting its passengers.
-- driver_bus has no "companyId", so a driver's bus assignment stays checked by the service only.
-- Rollback: prisma/rollbacks/20261223110000_f51_company_links.down.sql
--
-- The preflight refuses, listing every rule existing rows break, rather than changing data.
-- The DDL runs in an explicit transaction because `prisma migrate deploy` runs
-- statements one by one.

DO $$
DECLARE
  problems text[] := '{}';
  n bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FK_trips_bus_company') THEN
    RAISE EXCEPTION 'F51: constraint "FK_trips_bus_company" already exists. Check the database before running this migration.'
      USING ERRCODE = 'duplicate_object';
  END IF;

  SELECT count(*) INTO n FROM "trips" t JOIN "routes" r ON r.id = t."routeId"
  WHERE r."companyId" <> t."companyId";
  IF n > 0 THEN problems := problems || format('%s trip(s) use a route of another company', n); END IF;

  SELECT count(*) INTO n FROM "trips" t JOIN "buses" b ON b.id = t."busId"
  WHERE b."companyId" <> t."companyId";
  IF n > 0 THEN problems := problems || format('%s trip(s) use a bus of another company', n); END IF;

  SELECT count(*) INTO n FROM "trips" t JOIN "drivers" d ON d.id = t."driverId"
  WHERE d."companyId" <> t."companyId";
  IF n > 0 THEN problems := problems || format('%s trip(s) have a driver of another company', n); END IF;

  SELECT count(*) INTO n FROM "trips" t JOIN "users" u ON u.id = t."conductorId"
  WHERE u."companyId" IS DISTINCT FROM t."companyId";
  IF n > 0 THEN problems := problems || format('%s trip(s) have a conductor who is not of the trip''s company', n); END IF;

  IF array_length(problems, 1) > 0 THEN
    RAISE EXCEPTION 'F51: existing rows break the new rules: %. Correct them first.',
      array_to_string(problems, '; ')
      USING ERRCODE = 'foreign_key_violation';
  END IF;
END $$;

BEGIN;

CREATE UNIQUE INDEX "UQ_buses_id_company" ON "buses"("id", "companyId");
CREATE UNIQUE INDEX "UQ_drivers_id_company" ON "drivers"("id", "companyId");
CREATE UNIQUE INDEX "UQ_routes_id_company" ON "routes"("id", "companyId");
CREATE UNIQUE INDEX "UQ_users_id_company" ON "users"("id", "companyId");

ALTER TABLE "trips" DROP CONSTRAINT "FK_3fcad6442389eeb7aea5f1f25a8";
ALTER TABLE "trips" DROP CONSTRAINT "FK_5cb200e0bc5828053dd3d60cfd8";
ALTER TABLE "trips" DROP CONSTRAINT "FK_fc5a8911f85074a660a4304baa1";
ALTER TABLE "trips" DROP CONSTRAINT "FK_trips_conductorId";

ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_route_company" FOREIGN KEY ("routeId", "companyId")
  REFERENCES "routes"("id", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_bus_company" FOREIGN KEY ("busId", "companyId")
  REFERENCES "buses"("id", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_driver_company" FOREIGN KEY ("driverId", "companyId")
  REFERENCES "drivers"("id", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE "trips" ADD CONSTRAINT "FK_trips_conductor_company" FOREIGN KEY ("conductorId", "companyId")
  REFERENCES "users"("id", "companyId") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE "booking_passengers" DROP CONSTRAINT "FK_89cc361c56db5ac3af384794cc9";
ALTER TABLE "booking_passengers" ADD CONSTRAINT "FK_89cc361c56db5ac3af384794cc9" FOREIGN KEY ("bookingId")
  REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

COMMIT;
