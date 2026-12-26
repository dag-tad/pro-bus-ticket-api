import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { PaginationDto } from './pagination.dto';

export const ROUTE_STATUS_FILTERS = ['active', 'inactive'] as const;
export type RouteStatusFilter = (typeof ROUTE_STATUS_FILTERS)[number];

/**
 * `GET /routes/paginate`: the list query, plus the routes page's status
 * filter. The search matches the origin and destination cities and
 * terminals, the description and the stops.
 */
export class RouteListQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Only active (isActive true) or inactive routes',
    enum: ROUTE_STATUS_FILTERS,
  })
  @IsOptional()
  @IsIn(ROUTE_STATUS_FILTERS)
  status?: RouteStatusFilter;
}
