import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  ValidateNested,
} from 'class-validator';
import { DriverLicenseDTO } from './driver-license.dto';
import { Gender } from 'src/enums/gender.enum';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';

export class CreateUserDTO {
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

  @IsString()
  @IsOptional()
  password: string;

  @IsString()
  @IsOptional()
  fanNumber: string;

  /** Only a super admin chooses it; a company admin's users join their company. */
  @IsUUID()
  @IsOptional()
  companyId: string;

  @IsOptional()
  @IsEnum(Gender)
  gender: Gender;

  @IsEnum(ROLE)
  role: ROLE;

  @IsEnum(REALM)
  realm: REALM;

  /** Two-step sign-in (a code by SMS after the password); off when left out. */
  @IsOptional()
  @IsBoolean()
  enable2FA?: boolean;

  /** Required for a DRIVER, refused for any other role: the driver record is created with the user. */
  @IsOptional()
  @ValidateNested()
  @Type(() => DriverLicenseDTO)
  driver?: DriverLicenseDTO;
}
