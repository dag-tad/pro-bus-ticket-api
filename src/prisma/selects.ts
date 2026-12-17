import { Prisma } from '../generated/prisma/client';
import { formatDecimal } from './decimal';
import { regionFromPrisma } from './region';
import { REGION } from '../enums/region.enum';
import { Gender, Realm, Role } from '../generated/prisma/enums';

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
export type TransportCompanyResponse = Omit<
  TransportCompanyRow,
  'commissionValue'
> & { commissionValue: string };

export function toTransportCompanyResponse(
  company: TransportCompanyRow,
): TransportCompanyResponse {
  return {
    ...company,
    commissionValue: formatDecimal(company.commissionValue),
  };
}
