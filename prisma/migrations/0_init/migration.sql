-- Baseline of the schema TypeORM created (PRISMA_MIGRATION_PLAN.md step 2).
-- Production already has all of this: there it is marked applied with
-- `prisma migrate resolve --applied 0_init` and never executed.

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- Needed by the uuid_generate_v4() column defaults (already present in production).
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- CreateEnum
CREATE TYPE "bookings_bookingtype_enum" AS ENUM ('self', 'proxy');

-- CreateEnum
CREATE TYPE "bookings_status_enum" AS ENUM ('pending', 'confirmed', 'cancelled', 'completed', 'expired');

-- CreateEnum
CREATE TYPE "bus_models_class_enum" AS ENUM ('standard', 'vip', 'lexury', 'sleeper');

-- CreateEnum
CREATE TYPE "bus_models_fueltype_enum" AS ENUM ('diesel', 'petrol', 'electric', 'hybrid');

-- CreateEnum
CREATE TYPE "buses_status_enum" AS ENUM ('active', 'maintenance', 'retired', 'inactive');

-- CreateEnum
CREATE TYPE "cities_region_enum" AS ENUM ('Addis Ababa', 'Dire Dawa', 'Tigray', 'Afar', 'Amhara', 'Benishangul', 'Central Ethiopia', 'Gambela', 'Harari', 'Oromia', 'Sidama', 'Somali', 'South western Ethiopia');

-- CreateEnum
CREATE TYPE "company_payouts_status_enum" AS ENUM ('pending', 'processing', 'completed', 'failed');

-- CreateEnum
CREATE TYPE "company_subscriptions_plan_enum" AS ENUM ('basic', 'premium', 'enterprise');

-- CreateEnum
CREATE TYPE "company_subscriptions_status_enum" AS ENUM ('active', 'expired', 'cancelled', 'pending');

-- CreateEnum
CREATE TYPE "drivers_status_enum" AS ENUM ('ACTIVE', 'ON_LIVE', 'SUSPENDED', 'INACTIVE');

-- CreateEnum
CREATE TYPE "payments_paymentchannel_enum" AS ENUM ('mobile_app', 'web', 'ussd', 'agent', 'terminal');

-- CreateEnum
CREATE TYPE "payments_paymentmethod_enum" AS ENUM ('telebirr', 'bank_transfer', 'card', 'cash');

-- CreateEnum
CREATE TYPE "payments_status_enum" AS ENUM ('pending', 'completed', 'failed', 'refunded', 'partially_refunded', 'cancelled', 'expired');

-- CreateEnum
CREATE TYPE "refunds_reason_enum" AS ENUM ('cancellation', 'dispute', 'duplicate_payment', 'fraud', 'technical_error', 'company_cancellation');

-- CreateEnum
CREATE TYPE "refunds_status_enum" AS ENUM ('pending', 'approved', 'rejected', 'processed', 'failed');

-- CreateEnum
CREATE TYPE "transport_companies_commissiontype_enum" AS ENUM ('percentage', 'fixed');

-- CreateEnum
CREATE TYPE "transport_companies_status_enum" AS ENUM ('PENDING', 'ACTIVE', 'SUSPENDED', 'INACTIVE', 'REJECTED');

-- CreateEnum
CREATE TYPE "trip_seats_status_enum" AS ENUM ('AVAILABLE', 'HELD', 'BOOKED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "trips_status_enum" AS ENUM ('scheduled', 'on_time', 'delayed', 'cancelled', 'completed');

-- CreateEnum
CREATE TYPE "users_gender_enum" AS ENUM ('MALE', 'FEMALE');

-- CreateEnum
CREATE TYPE "users_notificationmethod_enum" AS ENUM ('EMAIL', 'SMS');

-- CreateEnum
CREATE TYPE "users_realm_enum" AS ENUM ('SYSTEM', 'TRANSPORT_COMPANY', 'PASSANGER', 'PROXY_BOOKER');

-- CreateEnum
CREATE TYPE "users_role_enum" AS ENUM ('COMPANY_ADMIN', 'SUPER_ADMIN', 'TRANSPORT_COMPANY_MANAGER', 'DISPACHER', 'DRIVER', 'CONDUCTOR', 'CHECKER', 'MAKER', 'PASSANGER', 'SALES');

-- CreateTable
CREATE TABLE "booking_passengers" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "bookingId" UUID NOT NULL,
    "passengerId" UUID NOT NULL,
    "tripSeatId" UUID NOT NULL,
    "seatNumber" VARCHAR NOT NULL,
    "platformFee" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "totalAmount" DECIMAL(10,2) NOT NULL,
    "isBoarded" BOOLEAN NOT NULL DEFAULT false,
    "boardedAt" TIMESTAMPTZ(6),
    "ticketNumber" VARCHAR,
    "qrCodeUrl" VARCHAR,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_cc75ac043d2aee4cca8907ae5d7" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bookings" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "orderNumber" VARCHAR,
    "externalReferenceId" VARCHAR,
    "bookingType" "bookings_bookingtype_enum" NOT NULL,
    "status" "bookings_status_enum" NOT NULL DEFAULT 'pending',
    "fare" DECIMAL(10,2) NOT NULL,
    "platformFee" DECIMAL(10,2) NOT NULL,
    "totalAmount" DECIMAL(10,2) NOT NULL,
    "expiresAt" TIMESTAMPTZ(6),
    "paymentTime" TIMESTAMPTZ(6),
    "cancellationTime" TIMESTAMPTZ(6),
    "cancellationReason" VARCHAR,
    "refundAmount" DECIMAL(10,2),
    "isBoarded" BOOLEAN NOT NULL DEFAULT false,
    "boardedAt" TIMESTAMPTZ(6),
    "qrCodeUrl" VARCHAR,
    "specialRequests" JSONB,
    "cancellationPolicyId" VARCHAR,
    "bookerId" UUID,
    "tripId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewRequired" BOOLEAN DEFAULT false,
    "reviewReason" TEXT,

    CONSTRAINT "PK_bee6805982cc1e248e94ce94957" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "busModel_company" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "busModelId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "seatLayout" JSON NOT NULL,

    CONSTRAINT "PK_06f1e84e907f64b0bcdaa517089" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bus_models" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "model" VARCHAR NOT NULL,
    "manufacturer" VARCHAR NOT NULL,
    "yearOfManufacture" INTEGER NOT NULL,
    "totalSeats" INTEGER NOT NULL,
    "class" "bus_models_class_enum",
    "fuelType" "bus_models_fueltype_enum",
    "seatLayout" JSON,
    "amenities" JSON,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdById" UUID NOT NULL,
    "updatedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_1d5672bc032127e0b11e84cf13c" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "buses" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "companyId" UUID NOT NULL,
    "busModelId" UUID NOT NULL,
    "plateNumber" VARCHAR NOT NULL,
    "busNumber" VARCHAR NOT NULL,
    "status" "buses_status_enum" NOT NULL DEFAULT 'active',
    "seatLayout" JSON,
    "createdById" UUID NOT NULL,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_ddebc0eeba64a019ae072975947" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bussModel_company" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "busModelId" VARCHAR NOT NULL,
    "seats" VARCHAR NOT NULL,
    "companyId" VARCHAR NOT NULL,

    CONSTRAINT "PK_633dc7e124e4e3c6b51cdbdb0ba" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cancellation_policies" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "companyId" UUID NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_325e14a8f8003ef85146eecfc57" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cancellation_policy_tiers" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "hoursBeforeDeparture" DECIMAL(5,2) NOT NULL,
    "refundPercentage" DECIMAL(5,2) NOT NULL,
    "timeWindowLabel" VARCHAR,
    "policy_tier_id" UUID NOT NULL,

    CONSTRAINT "PK_45a84afa47e99605785ad63c2b2" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cities" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "region" "cities_region_enum" NOT NULL,
    "cityName" VARCHAR NOT NULL,
    "createdById" UUID,
    "updatedById" UUID,
    "createdAt" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6),

    CONSTRAINT "PK_4762ffb6e5d198cfec5606bc11e" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "company_documents" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "type" VARCHAR NOT NULL,
    "name" VARCHAR NOT NULL,
    "fileUrl" VARCHAR NOT NULL,
    "companyId" UUID NOT NULL,
    "uploadedById" UUID NOT NULL,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_df54bfe584d2de1b722f3072629" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "company_payouts" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "payoutReference" VARCHAR NOT NULL,
    "totalBookingAmount" DECIMAL(10,2) NOT NULL,
    "totalCommission" DECIMAL(10,2) NOT NULL,
    "netAmount" DECIMAL(10,2) NOT NULL,
    "amountPaid" DECIMAL(10,2) NOT NULL,
    "status" "company_payouts_status_enum" NOT NULL DEFAULT 'pending',
    "transactionId" VARCHAR,
    "bookingBreakdown" JSON,
    "notes" JSON,
    "companyId" VARCHAR NOT NULL,
    "periodStart" TIMESTAMP(6) NOT NULL,
    "periodEnd" TIMESTAMP(6) NOT NULL,
    "processedAt" TIMESTAMP(6),
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_71d84b0c284a85b772094623085" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "company_ratings" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "passengerName" VARCHAR,
    "passengerPhone" VARCHAR NOT NULL,
    "categories" JSON,
    "tags" JSON,
    "isVerified" BOOLEAN NOT NULL DEFAULT false,
    "response" VARCHAR,
    "companyId" UUID NOT NULL,
    "bookingId" UUID,
    "respondedAt" TIMESTAMP(6),
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_a10de09a8e4bb68ae92eb40876b" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "company_subscriptions" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "plan" "company_subscriptions_plan_enum" NOT NULL,
    "monthlyFee" DECIMAL(10,2) NOT NULL,
    "commissionRate" DECIMAL(10,2) NOT NULL,
    "status" "company_subscriptions_status_enum" NOT NULL DEFAULT 'active',
    "features" JSON,
    "cancellationReason" VARCHAR,
    "companyId" VARCHAR NOT NULL,
    "startDate" TIMESTAMP(6) NOT NULL,
    "endDate" TIMESTAMP(6) NOT NULL,
    "cancelledAt" TIMESTAMP(6),
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_2dad37af4a389c2878c9b67a050" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "driver_bus" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "driverId" UUID NOT NULL,
    "busId" UUID NOT NULL,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "assignedAt" TIMESTAMPTZ(6) NOT NULL,
    "unassignedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_92e49676aedd6940153fa7572e6" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "drivers" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "companyId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "licenseNumber" VARCHAR,
    "licenseClass" VARCHAR,
    "status" "drivers_status_enum" NOT NULL DEFAULT 'ACTIVE',
    "createdById" UUID NOT NULL,
    "updatedById" UUID,
    "drivingLicensIssuedOn" TIMESTAMP(6) NOT NULL,
    "drivingLicenseExpresOn" TIMESTAMP(6) NOT NULL,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_92ab3fb69e566d3eb0cae896047" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "passengers" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "fullName" VARCHAR,
    "phoneNumber" VARCHAR,
    "idNumber" VARCHAR,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_9863c72acd866e4529f65c6c98c" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "transactionReference" VARCHAR NOT NULL,
    "gatewayTransactionId" VARCHAR,
    "bookingId" UUID,
    "payerId" VARCHAR NOT NULL,
    "companyId" VARCHAR NOT NULL,
    "paymentMethod" "payments_paymentmethod_enum" NOT NULL,
    "paymentChannel" "payments_paymentchannel_enum" NOT NULL,
    "status" "payments_status_enum" NOT NULL DEFAULT 'pending',
    "amount" DECIMAL(10,2) NOT NULL,
    "platformFee" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "gatewayFee" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "netAmount" DECIMAL(10,2) NOT NULL,
    "currency" VARCHAR NOT NULL DEFAULT 'ETB',
    "refundReason" VARCHAR,
    "refundAmount" DECIMAL(10,2),
    "refundTransactionReference" VARCHAR,
    "paymentMetadata" JSON,
    "failureDetails" JSON,
    "settlementReference" VARCHAR,
    "paymentInitiatedAt" TIMESTAMP(6) NOT NULL,
    "paymentCompletedAt" TIMESTAMP(6),
    "paymentFailedAt" TIMESTAMP(6),
    "refundProcessedAt" TIMESTAMP(6),
    "settledAt" TIMESTAMP(6),
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_197ab7af18c93fbb0c9b28b4a59" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_fees" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "type" "transport_companies_commissiontype_enum" NOT NULL,
    "value" DECIMAL(10,2) NOT NULL,
    "description" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "createdById" UUID NOT NULL,
    "updatedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "companyId" UUID,

    CONSTRAINT "platform_fees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_settings" (
    "key" VARCHAR NOT NULL,
    "value" JSONB NOT NULL,
    "updatedById" UUID,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "rating_requests" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "code" VARCHAR(16) NOT NULL,
    "tripId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    "bookingId" UUID,
    "phone" VARCHAR NOT NULL,
    "passengerName" VARCHAR,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "ratingId" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rating_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "refundReference" VARCHAR NOT NULL,
    "paymentId" VARCHAR NOT NULL,
    "bookingId" UUID NOT NULL,
    "requestedById" UUID NOT NULL,
    "reason" "refunds_reason_enum" NOT NULL,
    "reasonDescription" TEXT,
    "originalAmount" DECIMAL(10,2) NOT NULL,
    "refundAmount" DECIMAL(10,2) NOT NULL,
    "platformFeeRefunded" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "status" "refunds_status_enum" NOT NULL DEFAULT 'pending',
    "approvedBy" VARCHAR,
    "gatewayRefundId" VARCHAR,
    "metadata" JSON,
    "approvedAt" TIMESTAMP(6),
    "processedAt" TIMESTAMP(6),
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_5106efb01eeda7e49a78b869738" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "routes" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "companyId" UUID NOT NULL,
    "originCityId" UUID NOT NULL,
    "originTerminalId" UUID NOT NULL,
    "destinationCityId" UUID NOT NULL,
    "destinationTerminalId" UUID NOT NULL,
    "description" VARCHAR(255),
    "distance" INTEGER NOT NULL,
    "price" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "stops" JSON,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "estimatedDurationMinutes" INTEGER NOT NULL DEFAULT 0,
    "createdById" UUID,
    "updatedById" UUID,
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_76100511cdfa1d013c859f01d8b" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "terminals" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "name" VARCHAR NOT NULL,
    "address" JSON,
    "coordinates" JSON,
    "phone" VARCHAR,
    "email" VARCHAR,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "cityId" UUID,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_cd9f1bbe36836bffd5217d3fe60" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transport_companies" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "licenseNumber" VARCHAR NOT NULL,
    "name" VARCHAR NOT NULL,
    "tradeName" VARCHAR,
    "description" TEXT,
    "logoUrl" VARCHAR,
    "website" VARCHAR,
    "email" VARCHAR,
    "phoneNumber" VARCHAR NOT NULL,
    "alternativePhone" VARCHAR,
    "region" VARCHAR NOT NULL,
    "city" VARCHAR NOT NULL,
    "subcity" VARCHAR,
    "woreda" VARCHAR,
    "status" "transport_companies_status_enum" NOT NULL DEFAULT 'PENDING',
    "rejectionReason" TEXT,
    "commissionValue" DECIMAL(10,2) NOT NULL DEFAULT 5,
    "commissionType" "transport_companies_commissiontype_enum" NOT NULL DEFAULT 'percentage',
    "settings" JSON,
    "notificationPreferences" JSON,
    "createdById" UUID,
    "updatedById" UUID,
    "approvedById" UUID,
    "createdAt" TIMESTAMP(6) NOT NULL,
    "approvedAt" TIMESTAMP(6),
    "subscriptionStartDate" TIMESTAMP(6),
    "subscriptionEndDate" TIMESTAMP(6),
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastActiveAt" TIMESTAMP(6),

    CONSTRAINT "PK_9c14c4f40ca8b114e30106ae403" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trip_cancellation_policies" (
    "policyId" UUID NOT NULL,
    "tripId" UUID NOT NULL,

    CONSTRAINT "PK_95200e025229aff85b9e892148e" PRIMARY KEY ("policyId","tripId")
);

-- CreateTable
CREATE TABLE "trip_seats" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "tripId" UUID NOT NULL,
    "seatNumber" VARCHAR NOT NULL,
    "status" "trip_seats_status_enum" NOT NULL DEFAULT 'AVAILABLE',
    "bookingId" UUID,
    "expiresAt" TIMESTAMP(6),
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_cd38b2d3168a1f4cbaeabf82adc" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trips" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "companyId" UUID NOT NULL,
    "routeId" UUID NOT NULL,
    "busId" UUID NOT NULL,
    "driverId" UUID NOT NULL,
    "originCityId" UUID NOT NULL,
    "originTerminalId" UUID NOT NULL,
    "destinationCityId" UUID NOT NULL,
    "destinationTerminalId" UUID NOT NULL,
    "estimatedDuration" INTEGER NOT NULL DEFAULT 0,
    "baseFare" DECIMAL(10,2) NOT NULL,
    "currentFare" DECIMAL(10,2) NOT NULL,
    "totalSeats" INTEGER NOT NULL DEFAULT 0,
    "availableSeats" INTEGER NOT NULL DEFAULT 0,
    "bookedSeats" INTEGER NOT NULL DEFAULT 0,
    "status" "trips_status_enum" NOT NULL DEFAULT 'scheduled',
    "delayMinutes" INTEGER,
    "delayReason" VARCHAR,
    "isDynamicPricing" BOOLEAN NOT NULL DEFAULT false,
    "departureTime" TIMESTAMP(6) NOT NULL,
    "arrivalTime" TIMESTAMP(6) NOT NULL,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_f71c231dee9c05a9522f9e840f5" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "firstName" VARCHAR NOT NULL,
    "lastName" VARCHAR NOT NULL,
    "email" VARCHAR,
    "phone" VARCHAR NOT NULL,
    "password" VARCHAR,
    "passwordHistory" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "passwordSet" BOOLEAN NOT NULL DEFAULT false,
    "fanNumber" VARCHAR,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "lockedReason" TEXT,
    "enable2FA" BOOLEAN NOT NULL DEFAULT false,
    "notificationMethod" "users_notificationmethod_enum" NOT NULL DEFAULT 'SMS',
    "gender" "users_gender_enum",
    "realm" "users_realm_enum" NOT NULL,
    "role" "users_role_enum" NOT NULL,
    "profilePictureUrl" TEXT,
    "lastLogin" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" UUID,
    "companyId" UUID,

    CONSTRAINT "PK_a3ffb1c0c8416b9fc6f907b7433" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IDX_03f930c5658548b60c31092868" ON "booking_passengers"("bookingId", "passengerId");

-- CreateIndex
CREATE UNIQUE INDEX "IDX_1c94bd46b98b147fc88c729319" ON "booking_passengers"("bookingId", "tripSeatId");

-- CreateIndex
CREATE INDEX "IDX_7d895a3f015624351717b1ef0a" ON "bookings"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "IDX_9e20110f546c6dc24d8d88b8db" ON "bookings"("tripId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_077c163f18b75a197b171f95457" ON "buses"("plateNumber");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_e193b4d65da9f0781947280086c" ON "cities"("region", "cityName");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_379ef1e19c20b48ca210365fdb8" ON "company_payouts"("payoutReference");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_57d866371f392f459cd9ee46f6a" ON "drivers"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_754b3d50a8cc64f7ad5c24f62b4" ON "drivers"("licenseNumber");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_3ce03173f1f1ca0ef77a09175ff" ON "payments"("transactionReference");

-- CreateIndex
CREATE INDEX "platform_fees_companyId_enabled_idx" ON "platform_fees"("companyId", "enabled");

-- CreateIndex
CREATE INDEX "platform_fees_enabled_idx" ON "platform_fees"("enabled");

-- CreateIndex
CREATE UNIQUE INDEX "rating_requests_code_key" ON "rating_requests"("code");

-- CreateIndex
CREATE UNIQUE INDEX "rating_requests_ratingId_key" ON "rating_requests"("ratingId");

-- CreateIndex
CREATE INDEX "rating_requests_phone_createdAt_idx" ON "rating_requests"("phone", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "rating_requests_tripId_phone_key" ON "rating_requests"("tripId", "phone");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_ebb1308cf93c4a07c2cf6b4c964" ON "refunds"("refundReference");

-- CreateIndex
CREATE INDEX "IDX_034259e2e09c483d4c28aba875" ON "routes"("originTerminalId");

-- CreateIndex
CREATE INDEX "IDX_0e445a64b0dfc6deb0e994b61d" ON "routes"("originCityId", "destinationCityId");

-- CreateIndex
CREATE INDEX "IDX_98ff7ec0eb2a11892b256e6d83" ON "routes"("destinationTerminalId");

-- CreateIndex
CREATE INDEX "IDX_bfc50e825a9f05056cedc38976" ON "routes"("destinationCityId");

-- CreateIndex
CREATE INDEX "IDX_ce7884f211069a99a4384eee6f" ON "routes"("originCityId");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_522b55447fb9b7dd07f1612172a" ON "transport_companies"("licenseNumber");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_97f96904a43ef2868a791a3cf5a" ON "transport_companies"("name");

-- CreateIndex
CREATE INDEX "IDX_35e2197744ddd20c944dfe4776" ON "trip_cancellation_policies"("policyId");

-- CreateIndex
CREATE INDEX "IDX_ce3bfc614f6710eb8cc540eff5" ON "trip_cancellation_policies"("tripId");

-- CreateIndex
CREATE INDEX "IDX_40bdf16879345235d174492af0" ON "trip_seats"("tripId", "status");

-- CreateIndex
CREATE INDEX "IDX_d8bf201a27cc7e384dc053f5f8" ON "trip_seats"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "IDX_e0854d9988af63e16ce5263ca4" ON "trip_seats"("tripId", "seatNumber");

-- CreateIndex
CREATE UNIQUE INDEX "UQ_a000cca60bcf04454e727699490" ON "users"("phone");

-- AddForeignKey
ALTER TABLE "booking_passengers" ADD CONSTRAINT "FK_1ec6ea01f1fbc347e9064d573ec" FOREIGN KEY ("passengerId") REFERENCES "passengers"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "booking_passengers" ADD CONSTRAINT "FK_782612622c2bb96d299d7ec31ac" FOREIGN KEY ("tripSeatId") REFERENCES "trip_seats"("id") ON DELETE RESTRICT ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "booking_passengers" ADD CONSTRAINT "FK_89cc361c56db5ac3af384794cc9" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "FK_90a688dc05b1e57bb15ce040d92" FOREIGN KEY ("bookerId") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "bookings" ADD CONSTRAINT "FK_e33f0b046a54956d011b3d377ef" FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "busModel_company" ADD CONSTRAINT "FK_330e2e15662d473798acf163404" FOREIGN KEY ("busModelId") REFERENCES "bus_models"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "busModel_company" ADD CONSTRAINT "FK_bfaf658746d82983aed2b44fbc6" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "bus_models" ADD CONSTRAINT "FK_12cb450b2ad7986e59c842363ff" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bus_models" ADD CONSTRAINT "FK_7f27954d7a0fefd318bcf42c729" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "buses" ADD CONSTRAINT "FK_19fd42838f131adf973adeba067" FOREIGN KEY ("busModelId") REFERENCES "bus_models"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "buses" ADD CONSTRAINT "FK_3a711e4d22ed54fe7bf39c18873" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "buses" ADD CONSTRAINT "FK_6b8947f250a88bc6f9d52c3404f" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "buses" ADD CONSTRAINT "FK_9c95dd427817f6ad645263473f6" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "cancellation_policies" ADD CONSTRAINT "FK_d5b1d338c416add0e791d868d09" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "cancellation_policy_tiers" ADD CONSTRAINT "FK_09e38ecffbcf6c7df639ae4513b" FOREIGN KEY ("policy_tier_id") REFERENCES "cancellation_policies"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "cities" ADD CONSTRAINT "FK_961fea4fee387519eed7bd21709" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "cities" ADD CONSTRAINT "FK_de2990137584139a475a7f07750" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "company_documents" ADD CONSTRAINT "FK_39fd42fc76f424c44d528e8e77e" FOREIGN KEY ("uploadedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "company_documents" ADD CONSTRAINT "FK_5df6423bde85f3552abe9931acc" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "company_ratings" ADD CONSTRAINT "FK_08f1627c7e090ded99b38e33c57" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "company_ratings" ADD CONSTRAINT "FK_74665487a698fa8ea13c7766a78" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "driver_bus" ADD CONSTRAINT "FK_047fc56b045126395f479230488" FOREIGN KEY ("driverId") REFERENCES "drivers"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "driver_bus" ADD CONSTRAINT "FK_1f761f2b1b9b9904436cd095303" FOREIGN KEY ("busId") REFERENCES "buses"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "drivers" ADD CONSTRAINT "FK_57d866371f392f459cd9ee46f6a" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drivers" ADD CONSTRAINT "FK_658e386266eb3045c0fc9776dd2" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "drivers" ADD CONSTRAINT "FK_a8e9a03dac5e1a29598654428c4" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "drivers" ADD CONSTRAINT "FK_b6d45999d44bfe69a3bff80355d" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payments" ADD CONSTRAINT "FK_1ead3dc5d71db0ea822706e389d" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "platform_fees" ADD CONSTRAINT "platform_fees_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_fees" ADD CONSTRAINT "platform_fees_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_fees" ADD CONSTRAINT "platform_fees_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rating_requests" ADD CONSTRAINT "rating_requests_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rating_requests" ADD CONSTRAINT "rating_requests_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rating_requests" ADD CONSTRAINT "rating_requests_ratingId_fkey" FOREIGN KEY ("ratingId") REFERENCES "company_ratings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rating_requests" ADD CONSTRAINT "rating_requests_tripId_fkey" FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "FK_d629c71e0de9132100a4b4b81fc" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "FK_fe9b2d56085ba9f921253b663c8" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routes" ADD CONSTRAINT "FK_034259e2e09c483d4c28aba8753" FOREIGN KEY ("originTerminalId") REFERENCES "terminals"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routes" ADD CONSTRAINT "FK_46a82fa51b26ea2c331fef3ba96" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routes" ADD CONSTRAINT "FK_721c4d2f0ec7ae2b5ba3921529c" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routes" ADD CONSTRAINT "FK_98ff7ec0eb2a11892b256e6d833" FOREIGN KEY ("destinationTerminalId") REFERENCES "terminals"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routes" ADD CONSTRAINT "FK_af47350668aa83286f2489daa03" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routes" ADD CONSTRAINT "FK_bfc50e825a9f05056cedc389765" FOREIGN KEY ("destinationCityId") REFERENCES "cities"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "routes" ADD CONSTRAINT "FK_ce7884f211069a99a4384eee6f1" FOREIGN KEY ("originCityId") REFERENCES "cities"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "terminals" ADD CONSTRAINT "FK_00383460d7c8d52b12cb0a47bfc" FOREIGN KEY ("cityId") REFERENCES "cities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transport_companies" ADD CONSTRAINT "FK_08f27bec14e170111fb61e0302f" FOREIGN KEY ("approvedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "transport_companies" ADD CONSTRAINT "FK_b3b351bb494011fd4046da528ec" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "transport_companies" ADD CONSTRAINT "FK_bc0ea720feafa17594a8850375c" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trip_cancellation_policies" ADD CONSTRAINT "FK_35e2197744ddd20c944dfe4776d" FOREIGN KEY ("policyId") REFERENCES "cancellation_policies"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_cancellation_policies" ADD CONSTRAINT "FK_ce3bfc614f6710eb8cc540eff51" FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trip_seats" ADD CONSTRAINT "FK_d96322c68924e81ea660a9fc69e" FOREIGN KEY ("tripId") REFERENCES "trips"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trip_seats" ADD CONSTRAINT "FK_fa977a0cd428ba2d55730225eb0" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "FK_2170f3d64d7e1c0750816b62464" FOREIGN KEY ("destinationCityId") REFERENCES "cities"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "FK_2f16a49b89f54ff9f3234a2524e" FOREIGN KEY ("destinationTerminalId") REFERENCES "terminals"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "FK_3394c9a34dd5b2c8a35d5e140db" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "FK_3fcad6442389eeb7aea5f1f25a8" FOREIGN KEY ("routeId") REFERENCES "routes"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "FK_5cb200e0bc5828053dd3d60cfd8" FOREIGN KEY ("busId") REFERENCES "buses"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "FK_bb4d5563a6a7cba5640c10ee6ee" FOREIGN KEY ("originCityId") REFERENCES "cities"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "FK_eaee6e71cfe37fde5f7f31a37e9" FOREIGN KEY ("originTerminalId") REFERENCES "terminals"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "trips" ADD CONSTRAINT "FK_fc5a8911f85074a660a4304baa1" FOREIGN KEY ("driverId") REFERENCES "drivers"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "FK_51d635f1d983d505fb5a2f44c52" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "FK_6f9395c9037632a31107c8a9e58" FOREIGN KEY ("companyId") REFERENCES "transport_companies"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;
