import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  IsUUID,
  MaxLength,
  Validate,
} from 'class-validator';
import { IsValidDateTime } from './create-trip.dto';

const DATE_TIME =
  'YYYY-MM-DDTHH:MM in Ethiopian time (Africa/Addis_Ababa), or with Z or ±HH:MM';

/**
 * A change to a trip (audit F40, user decisions). Only the fields sent change.
 * Once the trip has an active booking or hold, its route, cities and terminals
 * are locked; the driver, the bus (if it has every booked or held seat) and the
 * times may still change, and the fare applies to new bookings only.
 */
export class UpdateTripDto {
  @ApiPropertyOptional({ description: 'Route ID' })
  @IsOptional()
  @IsUUID()
  routeId?: string;

  @ApiPropertyOptional({ description: 'Origin city ID' })
  @IsOptional()
  @IsUUID()
  originCityId?: string;

  @ApiPropertyOptional({ description: 'Destination city ID' })
  @IsOptional()
  @IsUUID()
  destinationCityId?: string;

  @ApiPropertyOptional({ description: 'Origin terminal ID' })
  @IsOptional()
  @IsUUID()
  originTerminalId?: string;

  @ApiPropertyOptional({ description: 'Destination terminal ID' })
  @IsOptional()
  @IsUUID()
  destinationTerminalId?: string;

  @ApiPropertyOptional({ description: 'Driver ID' })
  @IsOptional()
  @IsUUID()
  driverId?: string;

  @ApiPropertyOptional({
    description:
      'The onboard conductor (an enabled conductor or checker of the company); null removes it. Allowed with bookings.',
    nullable: true,
  })
  @IsOptional()
  @IsUUID()
  conductorId?: string | null;

  @ApiPropertyOptional({
    description:
      'Bus ID. With bookings, the new bus must have every booked or held seat number.',
  })
  @IsOptional()
  @IsUUID()
  busId?: string;

  @ApiPropertyOptional({
    description: `Departure date & time: ${DATE_TIME}`,
    example: '2026-07-02T08:00',
  })
  @IsOptional()
  @IsString()
  @Validate(IsValidDateTime)
  departureDateTime?: string;

  @ApiPropertyOptional({
    description: `Arrival date & time: ${DATE_TIME}`,
    example: '2026-07-02T14:00',
  })
  @IsOptional()
  @IsString()
  @Validate(IsValidDateTime)
  arrivalDateTime?: string;

  @ApiPropertyOptional({
    description: 'Fare per seat (ETB), for new bookings',
    example: 850,
  })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  fare?: number;

  @ApiPropertyOptional({ description: 'Estimated duration in minutes' })
  @IsOptional()
  @IsInt()
  @IsPositive()
  estimatedDuration?: number;
}

/** A company cancels its trip (audit F40). */
export class CancelTripDto {
  @ApiPropertyOptional({
    description: 'Why the trip is cancelled; kept on the trip and its bookings',
    example: 'Bus breakdown',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
