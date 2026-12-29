import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CommissionType } from 'src/enums/commission-type.enum';

/** The online gateways (env PAYMENT_GATEWAY, enum payment_gateway_enum). */
export const GATEWAY_NAMES = ['starpay', 'chapa'] as const;
export type GatewayName = (typeof GATEWAY_NAMES)[number];

/** Largest value the decimal(10,2) column holds. */
const MAX_FEE_VALUE = 99_999_999.99;

export class CreateGatewayFeeDTO {
  @ApiProperty({ enum: GATEWAY_NAMES, example: 'chapa' })
  @IsIn(GATEWAY_NAMES)
  gateway: GatewayName;

  @ApiProperty({
    enum: CommissionType,
    description:
      'percentage: percent of the amount paid; fixed: ETB added to each payment',
    example: CommissionType.PERCENTAGE,
  })
  @IsEnum(CommissionType)
  type: CommissionType;

  @ApiProperty({
    description: 'Percent (0–100) or ETB per payment, at most two decimals',
    example: 2.5,
  })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_FEE_VALUE)
  value: number;

  @ApiProperty({ example: 'Chapa processing fee' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  description: string;

  @ApiPropertyOptional({
    description:
      'Enable the fee now. Enabling disables the other fee of the same gateway.',
    default: false,
  })
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;
}

/** The gateway of a fee cannot be changed; create a new fee. */
export class UpdateGatewayFeeDTO {
  @ApiPropertyOptional({ enum: CommissionType })
  @IsEnum(CommissionType)
  @IsOptional()
  type?: CommissionType;

  @ApiPropertyOptional({ example: 3 })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_FEE_VALUE)
  @IsOptional()
  value?: number;

  @ApiPropertyOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({
    description: 'Enabling disables the other fee of the same gateway.',
  })
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @ApiPropertyOptional({
    description: 'Why the fee is changed; kept in the audit log entry only',
    example: 'Chapa changed its rate',
  })
  @IsString()
  @MaxLength(500)
  @IsOptional()
  note?: string;
}
