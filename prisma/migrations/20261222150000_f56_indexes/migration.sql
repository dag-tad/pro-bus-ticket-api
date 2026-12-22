-- F56: indexes for the lookups that run on every search and booking.
--   IDX_trips_route_departure            trip search: origin, destination and the departure day
--   IDX_passengers_phoneNumber           the passenger-overlap check (BR05) and ticket lookups by phone
--   IDX_booking_passengers_passengerId   from a passenger to their booked seats (the overlap check)
--   IDX_driver_bus_busId_isActive        a bus's current driver (the bus list for trip planning)
-- No data changes. Rollback: prisma/rollbacks/20261222150000_f56_indexes.down.sql

BEGIN;

CREATE INDEX "IDX_trips_route_departure" ON "trips"("originCityId", "destinationCityId", "departureTime");
CREATE INDEX "IDX_passengers_phoneNumber" ON "passengers"("phoneNumber");
CREATE INDEX "IDX_booking_passengers_passengerId" ON "booking_passengers"("passengerId");
CREATE INDEX "IDX_driver_bus_busId_isActive" ON "driver_bus"("busId", "isActive");

COMMIT;
