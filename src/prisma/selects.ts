import { Prisma } from '../generated/prisma/client';
import { formatDecimal } from './decimal';
import { regionFromPrisma } from './region';
import { REGION } from '../enums/region.enum';
import {
  BusClass,
  BusStatus,
  DriverStatus,
  Gender,
  Realm,
  Role,
} from '../generated/prisma/enums';

/**
 * Field selections that reproduce what the TypeORM entities returned. TypeORM only
 * returned declared entity columns (for example City has no `createdById`), while
 * Prisma returns every column unless told otherwise, so responses use these.
 */

/** City entity columns (no createdById / updatedById). */
export const citySelect = {
  id: true,
  region: true,
  cityName: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.CitySelect;

export type CityRow = Prisma.CityGetPayload<{ select: typeof citySelect }>;
export type CityResponse = Omit<CityRow, 'region'> & { region: REGION };

export function toCityResponse(city: CityRow): CityResponse {
  return { ...city, region: regionFromPrisma(city.region) };
}

/**
 * User entity columns WITHOUT secrets. The entity marks password, passwordHistory
 * and fanNumber @Exclude(), but no serializer applied it, so TypeORM responses
 * leaked them (audit F13, decision D7: fixed during the port).
 */
export const userPublicSelect = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  passwordSet: true,
  enabled: true,
  lockedReason: true,
  enable2FA: true,
  notificationMethod: true,
  gender: true,
  profilePictureUrl: true,
  realm: true,
  role: true,
  lastLogin: true,
  createdAt: true,
  updatedAt: true,
  createdById: true,
  companyId: true,
} satisfies Prisma.UserSelect;

export type UserPublicRow = Prisma.UserGetPayload<{
  select: typeof userPublicSelect;
}>;

/** The user's own fields plus a summary of their company (users without one get none). */
export interface UserCompanyDetail {
  id: string;
  firstName: string;
  lastName: string;
  realm: Realm;
  role: Role;
  email: string | null;
  phone: string;
  gender: Gender | null;
  enable2FA: boolean;
  createdAt: Date;
  enabled: boolean;
  profilePictureUrl?: string | null;
  companyId: string | null;
  companyName?: string;
  companyPhone?: string;
  companyRegion?: string;
  companyCity?: string;
}

/** A bus as the profile shows it: number, plate, status and model. */
export const profileBusSelect = {
  busNumber: true,
  plateNumber: true,
  status: true,
  model: {
    select: {
      manufacturer: true,
      model: true,
      totalSeats: true,
      class: true,
      amenities: true,
    },
  },
} satisfies Prisma.BusSelect;

type ProfileBusRow = Prisma.BusGetPayload<{ select: typeof profileBusSelect }>;

export interface ProfileBus {
  busNumber: string;
  plateNumber: string;
  /** active, maintenance, retired or inactive (mobile driver profile, 2027-01-01). */
  status: BusStatus;
  manufacturer: string;
  model: string;
  totalSeats: number;
  busClass: BusClass | null;
  /** The bus model's amenities that are on: tv, wifi, ac, … */
  amenities: string[];
}

/** The keys of a bus model's amenities JSON ({ tv: true, wifi: false, … }) that are true. */
function amenitiesOn(value: Prisma.JsonValue | null): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value)
    .filter(([, on]) => on === true)
    .map(([key]) => key);
}

export function toProfileBus(bus: ProfileBusRow): ProfileBus {
  return {
    busNumber: bus.busNumber,
    plateNumber: bus.plateNumber,
    status: bus.status,
    manufacturer: bus.model.manufacturer,
    model: bus.model.model,
    totalSeats: bus.model.totalSeats,
    busClass: bus.model.class,
    amenities: amenitiesOn(bus.model.amenities),
  };
}

/**
 * The signed-in user's own profile (/auth/me): their account, plus what the
 * profile page shows for their role. The Fayda number (fanNumber) is kept out
 * of every other response (D7); only its owner gets it, here.
 */
export interface MeDetail extends UserCompanyDetail {
  lastLogin: Date | null;
  fanNumber: string | null;
  /** Drivers only: the license on their driver record. */
  driverLicense: {
    licenseNumber: string | null;
    licenseClass: string | null;
    issuedOn: Date;
    expiresOn: Date;
    status: DriverStatus;
  } | null;
  /**
   * Drivers: the bus of their active driver_bus assignment. Conductors: the
   * bus of their next or current trip (not cancelled or completed, not yet
   * arrived), with that trip. Null for everyone else, or when there is none.
   */
  assignedBus:
    | (ProfileBus & {
        trip: {
          departureTime: Date;
          arrivalTime: Date;
          origin: string;
          destination: string;
        } | null;
      })
    | null;
}

export const userCompanySelect = {
  ...userPublicSelect,
  company: {
    select: { name: true, phoneNumber: true, city: true, region: true },
  },
} satisfies Prisma.UserSelect;

type UserCompanyRow = Prisma.UserGetPayload<{
  select: typeof userCompanySelect;
}>;

export function toUserCompanyDetail(
  user: UserCompanyRow,
  withProfilePicture: boolean,
): UserCompanyDetail {
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    realm: user.realm,
    role: user.role,
    email: user.email,
    phone: user.phone,
    gender: user.gender,
    enable2FA: user.enable2FA,
    createdAt: user.createdAt,
    enabled: user.enabled,
    ...(withProfilePicture
      ? { profilePictureUrl: user.profilePictureUrl }
      : {}),
    companyId: user.companyId,
    companyName: user.company?.name,
    companyPhone: user.company?.phoneNumber,
    companyCity: user.company?.city,
    companyRegion: user.company?.region,
  };
}

/** Terminal entity columns (no cityId). */
export const terminalSelect = {
  id: true,
  name: true,
  address: true,
  coordinates: true,
  phone: true,
  email: true,
  description: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.TerminalSelect;

/**
 * Company fields anyone may see (audit F13): the public profile. Licence,
 * commission, settings, status, subscription and audit ids stay internal.
 */
export const companyPublicSelect = {
  id: true,
  name: true,
  tradeName: true,
  description: true,
  logoUrl: true,
  website: true,
  email: true,
  phoneNumber: true,
  alternativePhone: true,
  region: true,
  city: true,
} satisfies Prisma.TransportCompanySelect;

/**
 * Bus fields shown to passengers before booking (F13): no plate number (shown
 * only to the ticket holder), no company or audit ids.
 */
export const busPublicSelect = {
  id: true,
  busNumber: true,
  status: true,
  seatLayout: true,
  model: {
    select: {
      id: true,
      model: true,
      manufacturer: true,
      yearOfManufacture: true,
      totalSeats: true,
      class: true,
      fuelType: true,
      seatLayout: true,
      amenities: true,
      description: true,
    },
  },
} satisfies Prisma.BusSelect;

/** TransportCompany: the entity declares every column. */
export type TransportCompanyRow = Prisma.TransportCompanyGetPayload<object>;
/** Where the company is paid: only for the super admin and the company's own admin. */
type BankColumns = 'bankName' | 'bankAccountNumber' | 'bankAccountHolder';

export type TransportCompanyResponse = Omit<
  TransportCompanyRow,
  'commissionValue' | BankColumns
> & { commissionValue: string };

/**
 * A company as trips, buses, drivers and company lists show it. The bank
 * details are left out: add `companyBankDetails` where the caller may see them.
 */
export function toTransportCompanyResponse(
  company: TransportCompanyRow,
): TransportCompanyResponse {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { bankName, bankAccountNumber, bankAccountHolder, ...rest } = company;
  return {
    ...rest,
    commissionValue: formatDecimal(company.commissionValue),
  };
}

export type CompanyBankDetails = {
  bankName: string;
  accountNumber: string;
  accountHolder: string;
} | null;

/** The company's bank details, or null when none are set. */
export function companyBankDetails(
  company: Pick<TransportCompanyRow, BankColumns>,
): CompanyBankDetails {
  return company.bankName &&
    company.bankAccountNumber &&
    company.bankAccountHolder
    ? {
        bankName: company.bankName,
        accountNumber: company.bankAccountNumber,
        accountHolder: company.bankAccountHolder,
      }
    : null;
}
