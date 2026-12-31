import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  ETHIOPIAN_MOBILE,
  ETHIOPIAN_MOBILE_MESSAGE,
} from 'src/common/ethiopian-phone';
import { MAX_SEATS_PER_BOOKING } from './create-booking.dto';

/**
 * Why the booker cancels, chosen in My bookings (optional, user decision
 * 2026-12-31). Stored in words with the cancellation, after who cancelled.
 */
export const CANCELLATION_REASONS = {
  change_of_plans: 'Change of travel plans',
  earlier_departure: 'Found an earlier departure',
  wrong_booking: 'Booked wrong date or seat',
  other: 'Other reason',
} as const;

export type CancellationReasonCode = keyof typeof CANCELLATION_REASONS;

/** Seats to cancel (audit F29); omitted means every remaining seat. */
export class CancelSeatsDto {
  @ApiProperty({
    description:
      'Seat numbers to cancel; omit to cancel every remaining seat of the booking',
    required: false,
    example: ['12', '13'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SEATS_PER_BOOKING)
  @IsString({ each: true })
  seats?: string[];

  @ApiProperty({
    description: 'Why the booker cancels; optional',
    required: false,
    enum: Object.keys(CANCELLATION_REASONS),
    example: 'change_of_plans',
  })
  @IsOptional()
  @IsIn(Object.keys(CANCELLATION_REASONS), {
    message: `reason must be one of: ${Object.keys(CANCELLATION_REASONS).join(', ')}`,
  })
  reason?: CancellationReasonCode;
}

/**
 * My bookings cancel, step 1 (user decision 2026-12-31): the seats the code
 * is for; omitted means every seat the caller may cancel.
 */
export class MyCancelCodeDto {
  @ApiProperty({
    description:
      'Seat numbers to cancel; omit for every seat you may cancel (the whole booking as its contact)',
    required: false,
    example: ['12'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SEATS_PER_BOOKING)
  @IsString({ each: true })
  seats?: string[];
}

/** My bookings cancel, step 2: the same seats, the SMS code and an optional reason. */
export class MyCancelDto extends CancelSeatsDto {
  @ApiProperty({ description: 'Code received by SMS', example: '123456' })
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be the 6-digit code from the SMS' })
  code: string;
}

/** The refund preview of chosen seats: `seats=12,13`; omitted means every seat you may cancel. */
export class MyCancelQuoteQueryDto {
  @ApiProperty({ required: false, example: '12,13' })
  @IsOptional()
  @IsString()
  @Matches(/^[^,]+(,[^,]+){0,9}$/, {
    message: 'seats must be seat numbers separated by commas',
  })
  seats?: string;
}

/** Cancellation by reference, step 1 (audit F29). */
export class CancelRequestDto {
  @ApiProperty({ example: 'BT-7KQ2M9XA' })
  @IsString()
  @IsNotEmpty()
  reference: string;

  @ApiProperty({
    description: "The booking's contact phone",
    example: '0911223344',
  })
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, { message: `phone ${ETHIOPIAN_MOBILE_MESSAGE}` })
  phone: string;
}

/** Cancellation by reference, step 2 (audit F29). */
export class CancelConfirmDto extends CancelRequestDto {
  @ApiProperty({ description: 'Code received by SMS', example: '123456' })
  @IsString()
  @IsNotEmpty()
  otp: string;

  @ApiProperty({
    description:
      'Seat numbers to cancel; omit to cancel every remaining seat of the booking',
    required: false,
    example: ['12'],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_SEATS_PER_BOOKING)
  @IsString({ each: true })
  seats?: string[];
}

/** The booker's phone, for a refund collected at the company (audit F29). */
export class RefundCollectionCodeDto {
  @ApiProperty({ description: "The booker's phone", example: '0911223344' })
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, { message: `phone ${ETHIOPIAN_MOBILE_MESSAGE}` })
  phone: string;
}

export class RefundPaidDto extends RefundCollectionCodeDto {
  @ApiProperty({
    description: 'Code the booker received by SMS',
    example: '123456',
  })
  @IsString()
  @IsNotEmpty()
  otp: string;
}

export class RefundListQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number = 10;

  @ApiProperty({
    required: false,
    description: 'pending, approved, rejected, processed or failed',
  })
  @IsOptional()
  @IsString()
  status?: string;
}
