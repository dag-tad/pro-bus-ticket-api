import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { PaginationDto } from './pagination.dto';

export const NOTIFICATION_KINDS = [
  'booking',
  'cancellation',
  'schedule_change',
  'broadcast',
  'code',
  'password',
] as const;
export const NOTIFICATION_STATUSES = ['pending', 'sent', 'failed'] as const;
export const BROADCAST_SEGMENTS = [
  'all_passengers',
  'trip_passengers',
  'company_customers',
  'company_staff',
] as const;

/** At most three SMS parts of 153 characters. */
export const BROADCAST_MAX_LENGTH = 459;

/** F44: the super admin's view of SMS sent by the platform. */
export class NotificationQueryDto extends PaginationDto {
  @ApiPropertyOptional({ enum: NOTIFICATION_STATUSES })
  @IsOptional()
  @IsIn(NOTIFICATION_STATUSES)
  status?: (typeof NOTIFICATION_STATUSES)[number];

  @ApiPropertyOptional({ enum: NOTIFICATION_KINDS })
  @IsOptional()
  @IsIn(NOTIFICATION_KINDS)
  kind?: (typeof NOTIFICATION_KINDS)[number];

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  bookingId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  tripId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUUID()
  broadcastId?: string;

  @ApiPropertyOptional({
    description: 'Mobile number, any spelling (09…, +2519…)',
    example: '0911223344',
  })
  @IsOptional()
  @IsString()
  phone?: string;
}

/** F44 (AD07): a broadcast SMS to one audience. */
export class CreateBroadcastDto {
  @ApiProperty({
    enum: BROADCAST_SEGMENTS,
    description:
      'all_passengers: every enabled passenger account; trip_passengers: every paid seat of tripId; company_customers: booking contacts of paid bookings on companyId trips departing from..to (Ethiopian days, optional); company_staff: enabled staff of companyId, or of every company',
  })
  @IsIn(BROADCAST_SEGMENTS)
  segment: (typeof BROADCAST_SEGMENTS)[number];

  @ApiProperty({
    description: `The text, at most ${BROADCAST_MAX_LENGTH} characters`,
    example: 'Bole terminal is closed on Friday; buses leave from Lamberet.',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @IsNotEmpty()
  @MaxLength(BROADCAST_MAX_LENGTH)
  message: string;

  @ApiPropertyOptional({ description: 'Required for trip_passengers' })
  @IsOptional()
  @IsUUID()
  tripId?: string;

  @ApiPropertyOptional({
    description: 'Required for company_customers; optional for company_staff',
  })
  @IsOptional()
  @IsUUID()
  companyId?: string;

  @ApiPropertyOptional({
    description: 'company_customers: first departure day (YYYY-MM-DD)',
    example: '2026-12-01',
  })
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({
    description: 'company_customers: last departure day (YYYY-MM-DD)',
    example: '2026-12-31',
  })
  @IsOptional()
  @IsString()
  to?: string;
}
