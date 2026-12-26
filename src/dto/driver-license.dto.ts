import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsDate, IsNotEmpty, IsString, MaxLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * A driver's licence, given when a DRIVER user is created and on the licence
 * edit. Dates are calendar days (YYYY-MM-DD); the expiry must come after the
 * issue date (checked in the service).
 */
export class DriverLicenseDTO {
  @ApiProperty({ example: 'ETH-DL-0482910' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  licenseNumber: string;

  @ApiProperty({ example: 'Public 1' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  licenseClass: string;

  @ApiProperty({ example: '2023-01-14' })
  @Type(() => Date)
  @IsDate({ message: 'issuedOn must be a valid date.' })
  issuedOn: Date;

  @ApiProperty({ example: '2028-01-13' })
  @Type(() => Date)
  @IsDate({ message: 'expiresOn must be a valid date.' })
  expiresOn: Date;
}
