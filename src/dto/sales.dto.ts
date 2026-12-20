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

/** Step 2: the code the booker received, and optionally the seats. */
export class SalesCancelConfirmDto extends SalesCancelRequestDto {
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
