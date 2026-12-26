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
 * `PATCH /terminals/:id/status` (manage terminal page): a terminal is Active
 * or Inactive. An inactive terminal is left out of its city's active
 * terminals; routes, trips and bookings already using it are unchanged.
 */
export class UpdateTerminalStatusDto {
  @ApiProperty({
    description: 'true: Active. false: Inactive.',
    example: false,
  })
  @IsBoolean()
  isActive: boolean;

  @ApiPropertyOptional({
    description:
      'Reason / audit note, kept in the status history. Optional; with an unchanged status it is recorded on its own.',
    example: 'Closed for renovation.',
    maxLength: MAX_STATUS_REASON_LENGTH,
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  note?: string;
}
