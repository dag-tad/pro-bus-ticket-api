import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { MAX_STATUS_REASON_LENGTH } from './update-transport-company-status.dto';

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * `PATCH /bus/model/:id/status` (decisions 2026-12-25): a model is Active
 * (`enabled`) or Inactive. An inactive model takes no new buses; existing
 * buses, trips and bookings are unchanged.
 */
export class UpdateBusModelStatusDto {
  @ApiProperty({
    description: 'true: Active. false: Inactive (no new buses on the model).',
    example: false,
  })
  @IsBoolean()
  enabled: boolean;

  @ApiPropertyOptional({
    description:
      'Reason / audit note, kept in the status history. Optional; with an unchanged status it is recorded on its own.',
    example: 'Superseded by the 2027 model.',
    maxLength: MAX_STATUS_REASON_LENGTH,
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  note?: string;
}
