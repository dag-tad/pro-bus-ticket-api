import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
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
