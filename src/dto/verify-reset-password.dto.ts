import { IsString, MinLength, MaxLength, IsNotEmpty } from 'class-validator';
import { Match } from '../util/match.decorator';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MAX_MESSAGE,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MIN_MESSAGE,
} from 'src/common/password';
import { ApiProperty } from '@nestjs/swagger';

export class VerifyResetPasswordDto {
  @ApiProperty({
    description: "User's phone number",
    example: '0911687411',
    required: true,
  })
  @IsString()
  @IsNotEmpty()
  phone: string;

  @ApiProperty({
    description: 'OTP',
    example: '123456',
    required: true,
  })
  @IsString()
  @IsNotEmpty()
  otp: string;

  @ApiProperty({
    description: 'New password',
    example: 'password',
    required: true,
  })
  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH, { message: PASSWORD_MIN_MESSAGE })
  @MaxLength(PASSWORD_MAX_LENGTH, { message: PASSWORD_MAX_MESSAGE })
  newPassword: string;

  @ApiProperty({
    description: 'Confirm password',
    example: 'password',
    required: true,
  })
  @IsString()
  @Match('newPassword', { message: 'Confirm password must match new password' })
  confirmPassword: string;
}
