import {
  ArrayMaxSize,
  IsEnum,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CompanyStatus } from 'src/enums/transport-company.enum';
import {
  BANK_ACCOUNT_NUMBER,
  COMPANY_DOCUMENT_TYPES,
  ETHIOPIAN_BANKS,
  MAX_COMPANY_DOCUMENTS,
} from 'src/common/company-registration';

/** Multipart fields arrive as strings: trimmed, and an empty one counts as not sent. */
export const optionalText = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

/** A repeated multipart field is an array; sent once it is a plain string. */
const asList = ({ value }: { value: unknown }) =>
  value === undefined || value === null || value === ''
    ? undefined
    : (Array.isArray(value) ? (value as unknown[]) : [value]).map((v) =>
        typeof v === 'string' ? v.trim() : v,
      );

/** Bank details (decisions 2026-12-24): optional, all three or none. */
export class CompanyBankFields {
  @ApiPropertyOptional({
    description: 'Bank the company is paid into',
    enum: ETHIOPIAN_BANKS,
  })
  @Transform(optionalText)
  @IsOptional()
  @IsIn(ETHIOPIAN_BANKS)
  bankName?: string;

  @ApiPropertyOptional({
    description: 'Account number, digits only',
    example: '1000123456789',
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string'
      ? optionalText({ value: value.replace(/[\s-]/g, '') })
      : value,
  )
  @IsOptional()
  @Matches(BANK_ACCOUNT_NUMBER, {
    message: 'bankAccountNumber must be 8 to 20 digits',
  })
  bankAccountNumber?: string;

  @ApiPropertyOptional({
    description: 'Name on the account',
    example: 'Selam Bus Line S.C.',
  })
  @Transform(optionalText)
  @IsOptional()
  @IsString()
  @MaxLength(128)
  bankAccountHolder?: string;
}

export class CreateTransportCompanyDTO extends CompanyBankFields {
  @ApiProperty({
    description: "Company's business license (FTA) number",
    example: 'FTA-41002',
  })
  @Transform(optionalText)
  @IsString()
  @IsNotEmpty()
  licenseNumber: string;

  @ApiProperty({ description: "Company's name", example: 'Selam Bus S.C.' })
  @Transform(optionalText)
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ description: "Company's trade name", example: 'Selam Bus' })
  @Transform(optionalText)
  @IsString()
  @IsNotEmpty()
  tradeName: string;

  @ApiPropertyOptional({
    description:
      "Description text to be displayed on the company's detail page",
    example:
      'Selam Bus Line Share Company is one of the largest long distance bus companies in Ethiopia.',
  })
  @Transform(optionalText)
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({
    description: "Company's website",
    example: 'https://selambus.com',
  })
  @Transform(optionalText)
  @IsOptional()
  @IsString()
  website?: string;

  @ApiProperty({
    description: "Company's official email",
    example: 'email@selambus.com',
  })
  @Transform(optionalText)
  @IsString()
  @IsNotEmpty()
  email: string;

  @ApiProperty({
    description: "Company's phone number",
    example: '+251115548800',
  })
  @Transform(optionalText)
  @IsString()
  @IsNotEmpty()
  phoneNumber: string;

  @ApiPropertyOptional({
    description: "Company's alternative phone number",
    example: '+251911204500',
  })
  @Transform(optionalText)
  @IsOptional()
  @IsString()
  alternativePhone?: string;

  @ApiProperty({ description: "Company's region", example: 'Addis Ababa' })
  @Transform(optionalText)
  @IsNotEmpty()
  @IsString()
  region: string;

  @ApiProperty({ description: "Company's city", example: 'Addis Ababa' })
  @Transform(optionalText)
  @IsNotEmpty()
  @IsString()
  city: string;

  @ApiPropertyOptional({ description: 'Subcity', example: 'Arada' })
  @Transform(optionalText)
  @IsOptional()
  @IsString()
  subcity?: string;

  @ApiPropertyOptional({ description: 'Woreda', example: '01' })
  @Transform(optionalText)
  @IsOptional()
  @IsString()
  woreda?: string;

  @ApiPropertyOptional({
    description:
      'Status to register the company with (default PENDING); ACTIVE records the super admin as its approver',
    enum: CompanyStatus,
  })
  @Transform(optionalText)
  @IsOptional()
  @IsEnum(CompanyStatus)
  status?: CompanyStatus;

  @ApiPropertyOptional({
    type: 'string',
    format: 'binary',
    description: 'Company logo (optional)',
  })
  @IsOptional()
  logo?: string;

  @ApiPropertyOptional({
    type: 'array',
    items: { type: 'string', format: 'binary' },
    description:
      'Verification documents (images or PDF), in the order of documentTypes',
  })
  @IsOptional()
  documents?: string[];

  @ApiPropertyOptional({
    type: [String],
    enum: COMPANY_DOCUMENT_TYPES,
    description: 'The type of each uploaded document, in order',
  })
  @Transform(asList)
  @IsOptional()
  @ArrayMaxSize(MAX_COMPANY_DOCUMENTS)
  @IsIn(COMPANY_DOCUMENT_TYPES, { each: true })
  documentTypes?: string[];

  @ApiPropertyOptional({
    type: [String],
    description:
      'A description of each uploaded document, in order ("" for none)',
  })
  @Transform(asList)
  @IsOptional()
  @ArrayMaxSize(MAX_COMPANY_DOCUMENTS)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  documentDescriptions?: string[];

  // company's admin information
  @ApiProperty({ description: 'Admin first name', example: 'Abebe' })
  @Transform(optionalText)
  @IsString()
  @IsNotEmpty()
  firstName: string;

  @ApiProperty({ description: 'Admin last name', example: 'Kebede' })
  @Transform(optionalText)
  @IsString()
  @IsNotEmpty()
  lastName: string;

  @ApiProperty({ description: 'Admin phone number', example: '+251911223344' })
  @Transform(optionalText)
  @IsString()
  @IsNotEmpty()
  phone: string;

  @ApiProperty({ description: 'Admin email', example: 'admin@company.com' })
  @Transform(optionalText)
  @IsString()
  adminEmail: string;
}
