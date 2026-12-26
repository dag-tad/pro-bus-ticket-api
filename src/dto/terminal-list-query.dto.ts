import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { REGION } from 'src/enums/region.enum';
import { PaginationDto } from './pagination.dto';

export const TERMINAL_STATUSES = ['active', 'inactive'] as const;
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

/** `GET /terminals/paginate`: the list query, plus the terminals page's filters. */
export class TerminalListQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: "Only terminals in this region (the terminal's city's region)",
    enum: REGION,
    example: 'Oromia',
  })
  @IsOptional()
  @IsIn(Object.values(REGION))
  region?: REGION;

  @ApiPropertyOptional({ description: 'Only terminals in this city' })
  @IsOptional()
  @IsUUID()
  cityId?: string;

  @ApiPropertyOptional({ enum: TERMINAL_STATUSES, example: 'active' })
  @IsOptional()
  @IsIn(TERMINAL_STATUSES)
  status?: TerminalStatus;
}
