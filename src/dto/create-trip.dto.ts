import { ApiProperty } from '@nestjs/swagger';
import {
  IsUUID,
  IsNotEmpty,
  IsString,
  IsNumber,
  IsPositive,
  IsOptional,
  ValidationArguments,
  ValidatorConstraintInterface,
  ValidatorConstraint,
  Validate,
} from 'class-validator';
import { parsePlatformDateTime } from 'src/common/ethiopian-time';

@ValidatorConstraint({ name: 'isValidDateTime', async: false })
export class IsValidDateTime implements ValidatorConstraintInterface {
  validate(text: string) {
    // F36: YYYY-MM-DDTHH:MM in Ethiopian time, or with Z / ±HH:MM
    return parsePlatformDateTime(text) !== null;
  }

  defaultMessage(args: ValidationArguments) {
    return 'Date must be in format: YYYY-MM-DDTHH:MM';
  }
}

@ValidatorConstraint({ name: 'isBefore', async: false })
export class IsBefore implements ValidatorConstraintInterface {
  validate(value: string, args: ValidationArguments) {
    const [relatedPropertyName] = args.constraints;
    const relatedValue = (args.object as any)[relatedPropertyName];
    
    if (!value || !relatedValue) return true;
    
    const date1 = parsePlatformDateTime(value);
    const date2 = parsePlatformDateTime(relatedValue);
    // an unreadable date is reported by IsValidDateTime
    if (!date1 || !date2) return true;

    return date1.getTime() > date2.getTime();
  }

  defaultMessage(args: ValidationArguments) {
    return `Departure must be before arrival`;
  }
}

@ValidatorConstraint({ name: 'isAtLeast30MinutesAfter', async: false })
export class IsAtLeast30MinutesAfter implements ValidatorConstraintInterface {
  validate(value: string, args: ValidationArguments) {
    const [relatedPropertyName] = args.constraints;
    const relatedValue = (args.object as any)[relatedPropertyName];
    
    if (!value || !relatedValue) return true;
    
    const dep = parsePlatformDateTime(relatedValue);
    const arr = parsePlatformDateTime(value);
    if (!dep || !arr) return true;
    const diffMinutes = (arr.getTime() - dep.getTime()) / (1000 * 60);
    
    return diffMinutes >= 30;
  }

  defaultMessage(args: ValidationArguments) {
    return 'Arrival must be at least 30 minutes after departure';
  }
}

export class CreateTripDTO {
  @ApiProperty({
    description: 'Route ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  @IsNotEmpty()
  routeId: string;

  @ApiProperty({
    description: 'Driver ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsString()
  @IsNotEmpty()
  driverId: string;

  @ApiProperty({
    description: 'Bus ID',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsString()
  @IsNotEmpty()
  busId: string;

  @ApiProperty({
    description:
      'Origin city (optional): taken from the route; if sent, it must match the route',
    required: false,
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  originCityId?: string;

  @ApiProperty({
    description:
      'Destination city (optional): taken from the route; if sent, it must match the route',
    required: false,
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  destinationCityId?: string;

  @ApiProperty({
    description:
      'Origin terminal id (optional): taken from the route; if sent, it must match the route',
    required: false,
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  originTerminalId?: string;

  @ApiProperty({
    description:
      'Destination terminal id (optional): taken from the route; if sent, it must match the route',
    required: false,
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  destinationTerminalId?: string;

  @ApiProperty({
    description:
      'Departure date & time: YYYY-MM-DDTHH:MM in Ethiopian time (Africa/Addis_Ababa), or with Z or ±HH:MM',
    example: '2026-07-02T23:35',
  })
  @IsString()
  @IsNotEmpty()
  @Validate(IsValidDateTime)
  departureDateTime: string

  @ApiProperty({
    description:
      'Arrival date & time: YYYY-MM-DDTHH:MM in Ethiopian time (Africa/Addis_Ababa), or with Z or ±HH:MM',
    example: '2026-07-02T23:35',
  })
  @IsString()
  @IsNotEmpty()
  @Validate(IsValidDateTime)
  @Validate(IsBefore, ['departureDateTime'])
  @Validate(IsAtLeast30MinutesAfter, ['departureDateTime'])
  arrivalDateTime: string

  @ApiProperty({
    description: 'Fare',
    example: 2315,
  })
  @IsNumber()
  @IsPositive()
  fare: number

  @ApiProperty({
    description: 'Estimated duration in minutes',
    example: 675,
  })
  @IsNumber()
  @IsPositive()
  estimatedDuration: number

  @ApiProperty({
    description:
      'The onboard conductor: an enabled conductor or checker of the company (optional)',
    required: false,
  })
  @IsOptional()
  @IsUUID()
  conductorId?: string;

  @ApiProperty({
    description: 'Description',
    example: 'Some description',
  })
  @IsString()
  @IsOptional()
  description: string;
}
