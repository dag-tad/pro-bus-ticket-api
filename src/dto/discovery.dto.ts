import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';

/** GET /booking/popular-routes: how many routes (default 4). */
export class PopularRoutesQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 10, default: 4 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  limit: number = 4;
}

/** GET /booking/operators: how many companies (default 4). */
export class OperatorsQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 20, default: 4 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  limit: number = 4;
}
