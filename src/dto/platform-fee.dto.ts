import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CommissionType } from 'src/enums/commission-type.enum';

/** Largest value the decimal(10,2) column holds. */
const MAX_FEE_VALUE = 99_999_999.99;

export class CreatePlatformFeeDTO {
  @ApiProperty({
    enum: CommissionType,
    description:
      'percentage: percent of each seat fare; fixed: ETB added to each seat',
    example: CommissionType.PERCENTAGE,
  })
  @IsEnum(CommissionType)
  type: CommissionType;

  @ApiProperty({
    description: 'Percent (0–100) or ETB per seat, at most two decimals',
    example: 7.5,
  })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_FEE_VALUE)
  value: number;

  @ApiPropertyOptional({ example: 'Standard passenger service fee' })
  @IsString()
  @MaxLength(500)
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({
    description:
      'Company the fee applies to; omit for the platform-wide (global) fee',
    example: '123e4567-e89b-12d3-a456-426614174000',
  })
  @IsUUID()
  @IsOptional()
  companyId?: string;

  @ApiPropertyOptional({
    description:
      'Enable the fee now. Enabling disables the other fee of the same scope.',
    default: false,
  })
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;
}

/** The scope (company or global) of a fee cannot be changed; create a new fee. */
export class UpdatePlatformFeeDTO {
  @ApiPropertyOptional({ enum: CommissionType })
  @IsEnum(CommissionType)
  @IsOptional()
  type?: CommissionType;

  @ApiPropertyOptional({ example: 20 })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_FEE_VALUE)
  @IsOptional()
  value?: number;

  @ApiPropertyOptional()
  @IsString()
  @MaxLength(500)
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({
    description: 'Enabling disables the other fee of the same scope.',
  })
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @ApiPropertyOptional({
    description:
      'Why the fee is changed; kept in the audit log entry only (decision 2026-12-28)',
    example: 'Paused during the holiday promotion',
  })
  @IsString()
  @MaxLength(500)
  @IsOptional()
  note?: string;
}
