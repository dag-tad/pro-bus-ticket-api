import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  ETHIOPIAN_MOBILE,
  ETHIOPIAN_MOBILE_MESSAGE,
} from 'src/common/ethiopian-phone';
import { CreateBookingDTO, MAX_SEATS_PER_BOOKING } from './create-booking.dto';

export const SALES_PAYMENTS = ['starpay', 'cash'] as const;

/**
 * A counter sale (audit F31, user decisions): the customer is the contact
 * person (booker and payer). StarPay pushes a USSD prompt to the customer's
 * phone; cash confirms the booking at once.
 */
export class SalesBookingDto extends CreateBookingDTO {
  @ApiProperty({ description: "The customer's name", example: 'Abebe Kebede' })
  @IsString()
  @IsNotEmpty()
  declare contactPersonName: string;

  @ApiProperty({
    description:
      "The customer's mobile number: StarPay's USSD prompt and the SMS of passengers without a phone go to it",
    example: '0911687411',
  })
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, {
    message: `contactPersonPhone ${ETHIOPIAN_MOBILE_MESSAGE}`,
  })
  declare contactPersonPhone: string;

  @ApiProperty({ enum: SALES_PAYMENTS, example: 'starpay' })
  @IsIn(SALES_PAYMENTS, { message: 'payment must be starpay or cash' })
  payment: (typeof SALES_PAYMENTS)[number];
}

export class SalesTripQueryDto {
  @ApiProperty({
    required: false,
    description:
      'Departure day (YYYY-MM-DD, Ethiopian time); default: upcoming trips',
  })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date must be YYYY-MM-DD' })
  date?: string;

  @IsOptional()
  @IsUUID()
  originCityId?: string;

  @IsOptional()
  @IsUUID()
  destinationCityId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

/** A sales cancellation, step 1 (F31, SP05): the booking reference. */
export class SalesCancelRequestDto {
  @ApiProperty({ example: 'BT-7KQ2M9XA' })
  @IsString()
  @IsNotEmpty()
  reference: string;
}

/**
 * Why a sales person cancels (mobile Cancel Booking design, user decision
 * 2027-01-01). Stored in words on the booking and refund, as a code in the
 * audit log.
 */
export const SALES_CANCELLATION_REASONS = {
  counter_request: 'Passenger requested at counter',
  schedule_delay: 'Departure schedule delay',
  duplicate_ticket: 'Duplicate ticket issued',
  emergency: 'Medical or travel emergency',
} as const;

export type SalesCancellationReasonCode =
  keyof typeof SALES_CANCELLATION_REASONS;

/** Step 2: the code the booker received, and optionally the seats and the reason. */
export class SalesCancelConfirmDto extends SalesCancelRequestDto {
  @ApiProperty({
    description:
      'Why the sales person cancels (the mobile app always sends one; optional for older clients)',
    required: false,
    enum: Object.keys(SALES_CANCELLATION_REASONS),
    example: 'counter_request',
  })
  @IsOptional()
  @IsIn(Object.keys(SALES_CANCELLATION_REASONS), {
    message: `reason must be one of: ${Object.keys(SALES_CANCELLATION_REASONS).join(', ')}`,
  })
  reason?: SalesCancellationReasonCode;

  @ApiProperty({
    description: 'The code the booker received by SMS',
    example: '123456',
  })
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

/** The dashboard period: Ethiopian days, both included; default today. */
export class SalesDashboardQueryDto {
  @ApiProperty({ required: false, example: '2026-12-01' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @ApiProperty({ required: false, example: '2026-12-31' })
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}

/** Quick ticket lookup (user decision 2026-12-29): reference or number, and a phone. */
export class SalesTicketLookupQueryDto {
  @ApiProperty({
    description: 'A booking reference or a 6-digit ticket number',
    example: 'BT-7KQ2M9XA',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  query: string;

  @ApiProperty({
    description: "The passenger's or the booker's phone",
    example: '0911687411',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  phone: string;
}

/** ETB with at most two decimals, up to 10,000,000. */
const CASH_AMOUNT = /^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/;

/** Closing the day at the counter (decisions 2026-12-29). */
export class SalesShiftCloseDto {
  @ApiProperty({
    description: 'Cash in the drawer when the day started (ETB)',
    example: '2000.00',
  })
  @IsString()
  @Matches(CASH_AMOUNT, {
    message: 'openingFloat must be an amount in ETB, with at most 2 decimals',
  })
  openingFloat: string;

  @ApiProperty({
    description: 'Cash counted in the drawer now (ETB)',
    example: '11430.00',
  })
  @IsString()
  @Matches(CASH_AMOUNT, {
    message: 'countedCash must be an amount in ETB, with at most 2 decimals',
  })
  countedCash: string;

  @ApiProperty({
    required: false,
    example: 'Handed over to the afternoon desk',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;
}

export class SalesCancelQuoteQueryDto {
  @ApiProperty({ example: 'BT-7KQ2M9XA' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  reference: string;

  @ApiProperty({
    required: false,
    description:
      'The seats to quote, separated by commas; omitted means every remaining seat',
    example: '12,13',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[^,]+(,[^,]+){0,9}$/, {
    message: 'seats must be seat numbers separated by commas',
  })
  seats?: string;
}

export class SalesPageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}
