import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { TripStatus } from 'src/enums/trip-status.enum';
import { TolerantPageDto } from './trip-search.dto';

/** Blank text (or what the web app sends for nothing) is left out. */
const blank = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' || trimmed === 'undefined' || trimmed === 'null'
    ? undefined
    : trimmed;
};

export const TRIP_STATUSES = Object.values(TripStatus);

/** The statuses the company admin sets on the Manage Trip page (decision 2026-12-27). */
export const LIVE_TRIP_STATUSES = [
  TripStatus.SCHEDULED,
  TripStatus.ON_TIME,
  TripStatus.DELAYED,
] as const;
export type LiveTripStatus = (typeof LIVE_TRIP_STATUSES)[number];

export const MAX_DELAY_MINUTES = 24 * 60;
export const MAX_TRIP_REASON_LENGTH = 200;

/** The trip pages' list: search, status filter and paging. */
export class TripListQueryDto extends TolerantPageDto {
  @ApiPropertyOptional({
    description:
      'Every word must match a city, terminal, bus number or plate, company, delay reason, trip code (TRP-xxxxxx) or, for company staff, a crew name',
  })
  @Transform(blank)
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({ enum: TRIP_STATUSES })
  @Transform(blank)
  @IsOptional()
  @IsIn(TRIP_STATUSES)
  status?: TripStatus;
}

/**
 * The live status of an open trip (Manage Trip). Cancelled and completed have
 * their own flows: POST /trip/:id/cancel and POST /boarding/trips/:id/complete.
 */
export class UpdateTripLiveStatusDto {
  @ApiProperty({ enum: LIVE_TRIP_STATUSES })
  @IsIn(LIVE_TRIP_STATUSES)
  status: LiveTripStatus;

  @ApiPropertyOptional({
    description: `Minutes late, 1 to ${MAX_DELAY_MINUTES}: required for delayed, not allowed otherwise`,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_DELAY_MINUTES)
  delayMinutes?: number;

  @ApiPropertyOptional({
    description: 'Shown to passengers and sales desks (and in the delay SMS)',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_TRIP_REASON_LENGTH)
  reason?: string;

  @ApiPropertyOptional({
    description:
      'Delayed only: SMS the bookers and passengers of active bookings; default true',
  })
  @IsOptional()
  @IsBoolean()
  notifyPassengers?: boolean;
}
