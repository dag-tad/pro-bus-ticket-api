import { ApiProperty } from '@nestjs/swagger';
import { IsEnum, IsNumber, Max, Min } from 'class-validator';
import { CommissionType } from 'src/enums/commission-type.enum';

/** Largest value the decimal(10,2) column holds. */
const MAX_COMMISSION_VALUE = 99_999_999.99;

/**
 * F43 (AD02; decisions 2026-12-21): a company's commission, set by the super
 * admin. Applies to bookings paid afterwards; no fixed 5–10 % band.
 */
export class UpdateCompanyCommissionDTO {
  @ApiProperty({
    enum: CommissionType,
    description:
      'percentage: percent of each seat fare; fixed: ETB per seat (never more than the fare)',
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
  @Max(MAX_COMMISSION_VALUE)
  value: number;
}
