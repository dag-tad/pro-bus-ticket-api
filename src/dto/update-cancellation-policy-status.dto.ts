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
 * `PATCH /cancellation-policy/:id/status` (user decisions 2026-12-27): one
 * active policy per company, so activating a policy deactivates the current
 * one. The only active policy may be deactivated; new bookings then get no
 * policy (the BR02 bands apply). Bookings already made keep their policy.
 */
export class UpdateCancellationPolicyStatusDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  enabled: boolean;

  @ApiPropertyOptional({
    description: 'Status change note, kept in the audit log',
    example: 'Holiday season schedule.',
    maxLength: MAX_STATUS_REASON_LENGTH,
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  note?: string;
}
