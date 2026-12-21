import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import {
  ETHIOPIAN_MOBILE,
  ETHIOPIAN_MOBILE_MESSAGE,
} from 'src/common/ethiopian-phone';
import { PaginationDto } from './pagination.dto';

/** Trims text; blank becomes null (cleared). */
const trimOrNull = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
};

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** F42 (PB09, PR01–PR07): one entry of a signed-in passenger's address book. */
export class CreateSavedPassengerDto {
  @ApiProperty({ description: 'Full name', example: 'Almaz Bekele' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  fullName: string;

  @ApiPropertyOptional({
    description:
      "The passenger's own mobile number, if any; may repeat within your list (a family phone).",
    example: '0911223344',
  })
  @Transform(trimOrNull)
  @IsOptional()
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, { message: `phone ${ETHIOPIAN_MOBILE_MESSAGE}` })
  phone?: string | null;

  @ApiPropertyOptional({
    description: 'National ID number; at most once in your list.',
    example: 'ET-12345',
  })
  @Transform(trimOrNull)
  @IsOptional()
  @IsString()
  @MaxLength(50)
  idNumber?: string | null;

  @ApiPropertyOptional({
    description:
      'Your private nickname for this passenger; never on tickets or manifests.',
    example: 'Mother',
  })
  @Transform(trimOrNull)
  @IsOptional()
  @IsString()
  @MaxLength(30)
  label?: string | null;
}

/** Fields left out stay as they are; null or "" clears phone, ID or label. */
export class UpdateSavedPassengerDto {
  @ApiPropertyOptional({ description: 'Full name', example: 'Almaz Bekele' })
  @Transform(trim)
  @ValidateIf((o: UpdateSavedPassengerDto) => o.fullName !== undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  fullName?: string;

  @ApiPropertyOptional({
    description: 'Mobile number; null or "" removes it.',
    example: '0911223344',
    nullable: true,
  })
  @Transform(trimOrNull)
  @IsOptional()
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, { message: `phone ${ETHIOPIAN_MOBILE_MESSAGE}` })
  phone?: string | null;

  @ApiPropertyOptional({
    description: 'National ID number; null or "" removes it.',
    example: 'ET-12345',
    nullable: true,
  })
  @Transform(trimOrNull)
  @IsOptional()
  @IsString()
  @MaxLength(50)
  idNumber?: string | null;

  @ApiPropertyOptional({
    description: 'Private nickname; null or "" removes it.',
    example: 'Mother',
    nullable: true,
  })
  @Transform(trimOrNull)
  @IsOptional()
  @IsString()
  @MaxLength(30)
  label?: string | null;
}

/** GET /booking/mine: optionally only the bookings made for one saved passenger. */
export class MyBookingsQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description:
      'Only bookings with a seat booked for this saved passenger of yours (F42).',
  })
  @IsOptional()
  @IsUUID()
  savedPassengerId?: string;
}
