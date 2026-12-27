import { ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/** F52 (user decisions): the tier limits; the order rules are in the service. */
export const MAX_POLICY_TIERS = 10;
export const MAX_TIER_HOURS = 999.99; // the column is DECIMAL(5, 2)

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CancellationPolicyTierDTO {
  @ApiProperty({
    description: `Hours before departure from which this tier applies, 0-${MAX_TIER_HOURS}, at most 2 decimals`,
    example: 24,
  })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_TIER_HOURS)
  hoursBeforeDeparture: number;

  @ApiProperty({ example: '1 day before departure', maxLength: 100 })
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  timeWindowLabel: string;

  @ApiProperty({
    description:
      'Percentage of the seat fare refunded, 0-100, at most 2 decimals',
    example: 80,
  })
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  refundPercentage: number;
}

export class CreateCancellationPolicyDTO {
  @ApiProperty({
    description:
      'Ignored: only a company admin saves policies, always for their own company (user decision 2026-12-27)',
    example: '123e4567-e89b-12d3-a456-426614174000',
    required: false,
  })
  @IsUUID()
  @IsOptional()
  companyId?: string;

  @ApiProperty({
    description: 'Cancellation policy for the month of August 2026',
    example: 'Some description',
    required: false,
  })
  @Transform(trimmed)
  @IsString()
  @IsOptional()
  description?: string;

  @ApiProperty({
    description:
      'Create only (user decision 2026-12-27): false saves the policy as an inactive draft and leaves the current active policy alone. Default true: the new policy replaces the active one. Ignored by edit.',
    example: true,
    required: false,
  })
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @ApiProperty({
    description: `1-${MAX_POLICY_TIERS} tiers with different hours; a tier closer to departure cannot refund more`,
    type: [CancellationPolicyTierDTO],
    example: [
      {
        hoursBeforeDeparture: 48,
        timeWindowLabel: '2 days before departure',
        refundPercentage: 80,
      },
      {
        hoursBeforeDeparture: 24,
        timeWindowLabel: '1 day before departure',
        refundPercentage: 60,
      },
      {
        hoursBeforeDeparture: 12,
        timeWindowLabel: '12 hours before departure',
        refundPercentage: 50,
      },
    ],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_POLICY_TIERS)
  @ValidateNested({ each: true })
  @Type(() => CancellationPolicyTierDTO)
  tiers: CancellationPolicyTierDTO[];
}
