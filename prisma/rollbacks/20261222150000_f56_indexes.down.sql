-- Reverses prisma/migrations/20261222150000_f56_indexes.
-- Prisma does not run down migrations. To roll back by hand:
--   1. run this script against the database (no data changes; the app works without them);
--   2. npx prisma migrate resolve --rolled-back 20261222150000_f56_indexes

DROP INDEX IF EXISTS "IDX_driver_bus_busId_isActive";
DROP INDEX IF EXISTS "IDX_booking_passengers_passengerId";
DROP INDEX IF EXISTS "IDX_passengers_phoneNumber";
DROP INDEX IF EXISTS "IDX_trips_route_departure";
