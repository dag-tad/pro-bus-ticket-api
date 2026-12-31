import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';
import { Match } from 'src/util/match.decorator';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_MAX_MESSAGE,
  PASSWORD_MIN_LENGTH,
  PASSWORD_MIN_MESSAGE,
} from 'src/common/password';

export class ChangePasswordDto {
  // Any length: an admin-given or older password may be shorter than the new rule.
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  currentPassword: string;

  @IsString()
  @MinLength(PASSWORD_MIN_LENGTH, { message: PASSWORD_MIN_MESSAGE })
  @MaxLength(PASSWORD_MAX_LENGTH, { message: PASSWORD_MAX_MESSAGE })
  newPassword: string;

  @IsString()
  @Match('newPassword', { message: 'Confirm password must match new password' })
  confirmPassword: string;
}
