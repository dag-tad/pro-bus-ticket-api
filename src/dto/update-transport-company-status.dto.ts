import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import { CompanyStatus } from 'src/enums/transport-company.enum';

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
    description: 'Why the company was rejected; only with status REJECTED',
    example: 'The trade licence could not be verified.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  rejectionReason?: string;
}
