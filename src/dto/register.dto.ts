import { ApiProperty } from '@nestjs/swagger';
import {
  Equals,
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import {
  ETHIOPIAN_MOBILE,
  ETHIOPIAN_MOBILE_MESSAGE,
} from 'src/common/ethiopian-phone';
import { Match } from '../util/match.decorator';
import { CONSENT_REQUIRED_MESSAGE } from '../auth/consent';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MAX_MESSAGE,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MIN_MESSAGE,
} from 'src/common/password';

/** Passenger sign-up, step 1: a code by SMS (audit F28). */
export class RegisterRequestDto {
  @ApiProperty({ description: 'Mobile number', example: '0911687411' })
  @IsString()
  @Matches(ETHIOPIAN_MOBILE, { message: `phone ${ETHIOPIAN_MOBILE_MESSAGE}` })
  phone: string;
}

/** Passenger sign-up, step 2: the code, the name and a password (audit F28). */
export class RegisterConfirmDto extends RegisterRequestDto {
  @ApiProperty({ description: 'Code received by SMS', example: '123456' })
  @IsString()
  @IsNotEmpty()
  otp: string;

  @ApiProperty({ example: 'Abebe' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  firstName: string;

  @ApiProperty({ example: 'Kebede' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  lastName: string;

  @ApiProperty({
    description: 'Optional (FR01); kept only when given',
    example: 'abebe@example.com',
    required: false,
  })
  @IsOptional()
  @IsEmail()
  @MaxLength(254)
  email?: string;

  @ApiProperty({ example: 'password' })
  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH, { message: PASSWORD_MIN_MESSAGE })
  @MaxLength(PASSWORD_MAX_LENGTH, { message: PASSWORD_MAX_MESSAGE })
  password: string;

  @ApiProperty({ example: 'password' })
  @IsString()
  @Match('password', { message: 'Confirm password must match password' })
  confirmPassword: string;

  @ApiProperty({
    description:
      'The sign-up box: agrees to the booking terms and SMS boarding notifications. Must be true; recorded in user_consents.',
    example: true,
  })
  @Equals(true, { message: CONSENT_REQUIRED_MESSAGE })
  acceptTerms: boolean;
}
