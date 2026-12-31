-- Passenger profile (decisions 2026-12-31): two optional fields a passenger may
-- fill in on their own profile.
--   users."nationalId"  national ID / Fayda number, up to 50 characters
--   users."city"        home city, free text, up to 100 characters
-- Both are nullable with no default: existing users get NULL. No data is changed.
-- Rollback: prisma/rollbacks/20261231110000_user_profile_fields.down.sql

ALTER TABLE "users" ADD COLUMN "nationalId" VARCHAR(50);
ALTER TABLE "users" ADD COLUMN "city" VARCHAR(100);
