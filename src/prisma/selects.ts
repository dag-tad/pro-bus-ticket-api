import { Prisma } from '../generated/prisma/client';
import { formatDecimal } from './decimal';
import { regionFromPrisma } from './region';
import { REGION } from '../enums/region.enum';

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
