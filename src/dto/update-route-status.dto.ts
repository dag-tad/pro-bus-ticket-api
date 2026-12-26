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
 * `PATCH /routes/:id/status`: an inactive route takes no new trips; trips
 * already scheduled on it, and their bookings, are unchanged.
 */
export class UpdateRouteStatusDto {
  @ApiProperty({ example: false })
  @IsBoolean()
  isActive: boolean;

  @ApiPropertyOptional({
    description:
      'Reason / operations note, kept in the status history. Optional; with an unchanged status it is recorded on its own.',
    example: 'Road works on the Ziway section.',
    maxLength: MAX_STATUS_REASON_LENGTH,
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  note?: string;
}
