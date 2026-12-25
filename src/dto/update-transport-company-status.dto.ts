import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { CompanyStatus } from 'src/enums/transport-company.enum';

/** The longest reason / audit note a status change accepts. */
export const MAX_STATUS_REASON_LENGTH = 500;

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class UpdateTransportCompanyStatusDTO {
  @ApiProperty({
    description: "Company's status",
    enum: CompanyStatus,
    example: 'ACTIVE',
    required: true,
  })
  @IsEnum(CompanyStatus)
  status: CompanyStatus;

  @ApiPropertyOptional({
    description:
      'Reason / audit note for the change: accepted with any status, required for SUSPENDED and REJECTED (decisions 2026-12-25)',
    example: 'The trade licence could not be verified.',
    maxLength: MAX_STATUS_REASON_LENGTH,
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  reason?: string;

  @ApiPropertyOptional({
    description:
      'Older name of `reason`, still accepted. When both are sent they must match.',
    deprecated: true,
  })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @IsNotEmpty()
  @MaxLength(MAX_STATUS_REASON_LENGTH)
  rejectionReason?: string;

  @ApiPropertyOptional({
    description:
      "Tell the company's admins about the change by SMS and email. Default false.",
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  notifyAdmin?: boolean;
}
