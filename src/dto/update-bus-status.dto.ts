import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { BusStatus } from 'src/enums/bus-status.enum';
import { MAX_STATUS_REASON_LENGTH } from './update-transport-company-status.dto';

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * `PATCH /bus/status/:id` (decisions 2026-12-26): a bus that is not active
 * cannot be put on a new trip; trips already scheduled on it are unchanged.
 * Every status can change to every other one.
 */
export class UpdateBusStatusDto {
  @ApiProperty({ enum: BusStatus, example: BusStatus.MAINTENANCE })
  @IsEnum(BusStatus)
  status: BusStatus;

  @ApiPropertyOptional({
    description:
      'Reason / audit note, kept in the status history. Optional; with an unchanged status it is recorded on its own.',
    example: 'Scheduled 50,000 km brake service.',
    maxLength: MAX_STATUS_REASON_LENGTH,
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  note?: string;
}
