import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { DriverStatus } from 'src/enums/driver-status.enum';
import { MAX_STATUS_REASON_LENGTH } from './update-transport-company-status.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Turns a user's sign-in on (Active) or off (Inactive), with an optional note. */
export class UpdateUserStatusDto {
  @ApiProperty({ example: false })
  @IsBoolean()
  enabled: boolean;

  @ApiPropertyOptional({ example: 'Left the company.' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  note?: string;
}

/** A driver's duty status: recorded and shown, not enforced at trip assignment. */
export class UpdateDutyStatusDto {
  @ApiProperty({ enum: DriverStatus, example: DriverStatus.ON_LIVE })
  @IsEnum(DriverStatus)
  status: DriverStatus;

  @ApiPropertyOptional({ example: 'Annual leave until Jan 20.' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  note?: string;
}
