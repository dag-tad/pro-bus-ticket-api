import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Min,
} from 'class-validator';
import { BusClass } from 'src/generated/prisma/enums';

export const TRIP_SORTS = ['price', 'departure', 'arrival', 'rating'] as const;
export type TripSort = (typeof TRIP_SORTS)[number];
export const MAX_TRIP_PAGE_SIZE = 100;
const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Blank, "undefined" and "null" (what the web app sends for nothing) are left out. */
const blank = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' || trimmed === 'undefined' || trimmed === 'null'
    ? undefined
    : trimmed;
};

/**
 * Paging the web app may send as NaN or nothing (F48, user decision): an
 * invalid value falls back to the default; a limit over 100 is 100.
 */
const pageNumber =
  (fallback: number, max = Number.MAX_SAFE_INTEGER) =>
  ({ value }: { value: unknown }) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 ? Math.min(n, max) : fallback;
  };

/** One or more values: repeated (?a=x&a=y) or comma-separated (?a=x,y). */
const list = ({ value }: { value: unknown }) => {
  if (value === undefined || value === null || value === '') return undefined;
  const values = (Array.isArray(value) ? value : [value])
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  return values.length ? values : undefined;
};

/** Paging that never rejects what the web app sends. */
export class TolerantPageDto {
  @ApiPropertyOptional({ description: 'Page (1-based); default 1' })
  @Transform(pageNumber(1))
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({
    description: `Trips per page; default 10, at most ${MAX_TRIP_PAGE_SIZE}`,
  })
  @Transform(pageNumber(10, MAX_TRIP_PAGE_SIZE))
  @IsInt()
  @Min(1)
  limit: number = 10;
}

/** F48 (FR05–FR07, RR04): the public trip search. */
export class SearchTripsQueryDto extends TolerantPageDto {
  @ApiPropertyOptional()
  @Transform(blank)
  @IsOptional()
  @IsUUID()
  departureCityId?: string;

  @ApiPropertyOptional()
  @Transform(blank)
  @IsOptional()
  @IsUUID()
  arrivalCityId?: string;

  @ApiPropertyOptional({
    description: 'The Ethiopian day (YYYY-MM-DD, or a date string with offset)',
  })
  @IsOptional()
  @IsString()
  departureDate?: string;

  @ApiPropertyOptional({
    description:
      'price (the seat fare), departure, arrival or rating (company average); default departure',
    enum: TRIP_SORTS,
  })
  @Transform(blank)
  @IsOptional()
  @IsIn(TRIP_SORTS)
  sortBy?: TripSort;

  @ApiPropertyOptional({
    description: 'ASC or DESC; default ASC, DESC for rating',
    enum: ['ASC', 'DESC'],
  })
  @Transform(({ value }: { value: unknown }) => {
    const v = blank({ value });
    return typeof v === 'string' ? v.toUpperCase() : v;
  })
  @IsOptional()
  @IsIn(['ASC', 'DESC'])
  sortOrder?: 'ASC' | 'DESC';

  @ApiPropertyOptional({ description: 'Lowest seat fare (ETB)' })
  @Transform(blank)
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  minPrice?: number;

  @ApiPropertyOptional({ description: 'Highest seat fare (ETB)' })
  @Transform(blank)
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  maxPrice?: number;

  @ApiPropertyOptional({
    description: 'Departing at or after (HH:MM, Ethiopian time)',
    example: '06:00',
  })
  @Transform(blank)
  @IsOptional()
  @Matches(HH_MM, { message: 'departureFrom must be HH:MM' })
  departureFrom?: string;

  @ApiPropertyOptional({
    description: 'Departing at or before (HH:MM, Ethiopian time)',
    example: '12:00',
  })
  @Transform(blank)
  @IsOptional()
  @Matches(HH_MM, { message: 'departureTo must be HH:MM' })
  departureTo?: string;

  @ApiPropertyOptional({
    description: 'One or more bus classes (comma-separated or repeated)',
    enum: Object.values(BusClass),
    isArray: true,
  })
  @Transform(list)
  @IsOptional()
  @IsIn(Object.values(BusClass), { each: true })
  busClass?: BusClass[];

  @ApiPropertyOptional({
    description:
      'One or more transport companies (comma-separated or repeated)',
    isArray: true,
  })
  @Transform(list)
  @IsOptional()
  @IsUUID('all', { each: true })
  companyId?: string[];
}

/** F48: the company's trip list. */
export class CompanyTripsQueryDto extends TolerantPageDto {
  @ApiPropertyOptional({
    description: 'Origin or destination city, bus number or plate',
  })
  @Transform(blank)
  @IsOptional()
  @IsString()
  search?: string;
}

/**
 * F56: the company's buses free on a day (trip planning). Was typed inline, so `page` and
 * `limit` reached the query as text and the route failed.
 */
export class AvailableBusesQueryDto extends TolerantPageDto {
  @ApiPropertyOptional({
    description: 'The Ethiopian day (YYYY-MM-DD, or a date string with offset)',
  })
  @IsString()
  departureDate: string;

  @ApiPropertyOptional({ description: 'Sent by the web app; not used' })
  @Transform(blank)
  @IsOptional()
  @IsString()
  search?: string;
}
