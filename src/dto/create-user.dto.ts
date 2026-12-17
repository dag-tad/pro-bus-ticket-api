import {
  IsEmail,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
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
}
