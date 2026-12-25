import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { CompanyStatus } from 'src/enums/transport-company.enum';
import { PaginationDto } from './pagination.dto';

/** `GET /transport-company`: the list query, plus a status filter (the dashboard's onboarding queue). */
export class CompanyListQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Only companies with this status',
    enum: CompanyStatus,
  })
  @IsOptional()
  @IsIn(Object.values(CompanyStatus))
  status?: CompanyStatus;
}
