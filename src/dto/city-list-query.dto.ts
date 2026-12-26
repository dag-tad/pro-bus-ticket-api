import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { REGION } from 'src/enums/region.enum';
import { PaginationDto } from './pagination.dto';

/** `GET /cities`: the list query, plus the cities page's region filter. */
export class CityListQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Only cities in this region',
    enum: REGION,
    example: 'Oromia',
  })
  @IsOptional()
  @IsIn(Object.values(REGION))
  region?: REGION;
}
