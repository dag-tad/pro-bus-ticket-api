import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { Gender } from 'src/enums/gender.enum';
import { ROLE } from 'src/enums/role.enum';

/**
 * What a user edit may change (F11). Password, fanNumber, realm and company are
 * not part of it: properties not declared here are stripped by validation.
 */
export class UpdateUserDTO {
  /** Optional; when sent it must be the user in the URL. */
  @IsUUID()
  @IsOptional()
  id: string;

  @IsString()
  @IsNotEmpty()
  firstName: string;

  @IsString()
  @IsNotEmpty()
  lastName: string;

  @IsEmail()
  @IsOptional()
  email: string;

  @IsString()
  @IsNotEmpty()
  phone: string;

  @IsOptional()
  @IsEnum(Gender)
  gender: Gender;

  @IsOptional()
  @IsEnum(ROLE)
  role: ROLE;

  @IsOptional()
  @IsBoolean()
  enable2FA?: boolean;
}
