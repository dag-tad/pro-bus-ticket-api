import { Region } from '../generated/prisma/enums';
import { REGION } from '../enums/region.enum';

/**
 * Stored region values contain spaces ("Addis Ababa"); Prisma enum members cannot,
 * so the client uses `Addis_Ababa`. The API keeps the REGION values, so every region
 * crossing the API boundary is translated here.
 */
const TO_PRISMA: Record<REGION, Region> = {
  [REGION.ADDIS_ABABA]: Region.Addis_Ababa,
  [REGION.DIRE_DAWA]: Region.Dire_Dawa,
  [REGION.TIGRAY]: Region.Tigray,
  [REGION.AFAR]: Region.Afar,
  [REGION.AMHARA]: Region.Amhara,
  [REGION.BENISHANGUL]: Region.Benishangul,
  [REGION.CENTRAL_ETHIOPIA]: Region.Central_Ethiopia,
  [REGION.GAMBELA]: Region.Gambela,
  [REGION.HARARI]: Region.Harari,
  [REGION.OROMIA]: Region.Oromia,
  [REGION.SIDAMA]: Region.Sidama,
  [REGION.SOMALI]: Region.Somali,
  [REGION.SOUTH_WESTERN_ETHIOPIA]: Region.South_western_Ethiopia,
};

const FROM_PRISMA = Object.fromEntries(
  Object.entries(TO_PRISMA).map(([api, prisma]) => [prisma, api]),
) as Record<Region, REGION>;

export function regionToPrisma(region: REGION): Region {
  return TO_PRISMA[region];
}

export function regionFromPrisma(region: Region): REGION {
  return FROM_PRISMA[region];
}
