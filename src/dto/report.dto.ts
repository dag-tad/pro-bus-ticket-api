import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID } from 'class-validator';
import {
  BookingStatus,
  BookingType,
  PaymentMethod,
  PaymentStatus,
} from 'src/generated/prisma/enums';
import { PaginationDto } from './pagination.dto';

export const REPORT_PERIODS = ['day', 'week', 'month'] as const;
export type ReportPeriod = (typeof REPORT_PERIODS)[number];

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Ethiopian days (F36), both included. */
class DayRangeFields {
  @ApiPropertyOptional({
    description: 'First Ethiopian day (YYYY-MM-DD); default 29 days before to',
    example: '2026-12-01',
  })
  @Transform(trim)
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({
    description: 'Last Ethiopian day (YYYY-MM-DD); default today',
    example: '2026-12-31',
  })
  @Transform(trim)
  @IsOptional()
  @IsString()
  to?: string;
}

/** F47 (TC07, AD04): a revenue report over Ethiopian days. */
export class RevenueReportQueryDto extends DayRangeFields {
  @ApiPropertyOptional({
    description:
      'Totals per day, per week (from Monday) or per calendar month; default day',
    enum: REPORT_PERIODS,
  })
  @IsOptional()
  @IsIn(REPORT_PERIODS)
  period?: ReportPeriod;

  @ApiPropertyOptional({
    description: 'Super admin only: one company (default all)',
  })
  @IsOptional()
  @IsUUID()
  companyId?: string;
}

/** F47 (TC04, AD04, AD05): totals and breakdowns over Ethiopian days. */
export class ReportSummaryQueryDto extends DayRangeFields {
  @ApiPropertyOptional({
    description: 'Super admin only: one company (default all)',
  })
  @IsOptional()
  @IsUUID()
  companyId?: string;
}

/** AD04: every company's figures over Ethiopian days. */
export class CompanyMetricsQueryDto extends DayRangeFields {}

/** F47 (TC03): the company's bookings, newest first. */
export class CompanyBookingsQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Booked on or after this Ethiopian day (YYYY-MM-DD)',
  })
  @Transform(trim)
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({
    description: 'Booked on or before this Ethiopian day (YYYY-MM-DD)',
  })
  @Transform(trim)
  @IsOptional()
  @IsString()
  to?: string;

  @ApiPropertyOptional({ enum: Object.values(BookingStatus) })
  @IsOptional()
  @IsIn(Object.values(BookingStatus))
  status?: BookingStatus;

  @ApiPropertyOptional({
    description: 'self or proxy (TC04)',
    enum: Object.values(BookingType),
  })
  @IsOptional()
  @IsIn(Object.values(BookingType))
  bookingType?: BookingType;

  @ApiPropertyOptional({ description: 'Only this trip' })
  @IsOptional()
  @IsUUID()
  tripId?: string;
}

/** F47 (AD03): payments for the super admin, newest first. */
export class TransactionsQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Started on or after this Ethiopian day (YYYY-MM-DD)',
  })
  @Transform(trim)
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({
    description: 'Started on or before this Ethiopian day (YYYY-MM-DD)',
  })
  @Transform(trim)
  @IsOptional()
  @IsString()
  to?: string;

  @ApiPropertyOptional({ enum: Object.values(PaymentStatus) })
  @IsOptional()
  @IsIn(Object.values(PaymentStatus))
  status?: PaymentStatus;

  @ApiPropertyOptional({ enum: Object.values(PaymentMethod) })
  @IsOptional()
  @IsIn(Object.values(PaymentMethod))
  method?: PaymentMethod;
}
