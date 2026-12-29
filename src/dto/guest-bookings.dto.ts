import { ApiProperty } from '@nestjs/swagger';
import {
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  ETHIOPIAN_MOBILE,
  ETHIOPIAN_MOBILE_MESSAGE,
} from 'src/common/ethiopian-phone';

/**
 * My bookings without an account, step 1 (user decisions 2026-12-29): a phone
 * number or a booking reference, exactly one of them.
 */
export class GuestCodeRequestDto {
  @ApiProperty({
    required: false,
    description: 'A phone number given when booking (contact or passenger)',
    example: '0911223344',
  })
  @IsOptional()
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, { message: `phone ${ETHIOPIAN_MOBILE_MESSAGE}` })
  phone?: string;

  @ApiProperty({
    required: false,
    description:
      "A booking reference; the code goes to the booking's contact phone",
    example: 'BT-7KQ2M9XA',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  reference?: string;
}

/** Step 2: the code received by SMS, with the same phone or reference. */
export class GuestCodeVerifyDto extends GuestCodeRequestDto {
  @ApiProperty({ description: 'Code received by SMS', example: '123456' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(6)
  code: string;
}

/** The seat whose ticket SMS is sent again. */
export class ResendTicketDto {
  @ApiProperty({ example: '12' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  seat: string;
}
