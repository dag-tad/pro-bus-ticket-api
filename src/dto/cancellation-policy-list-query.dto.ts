import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';
import { PaginationDto } from './pagination.dto';

export const POLICY_STATUS_FILTERS = ['active', 'inactive'] as const;
export type PolicyStatusFilter = (typeof POLICY_STATUS_FILTERS)[number];

/**
 * `GET /cancellation-policy/paginate`: the list query, plus the policies page's
 * status filter. The search matches the description, the policy code
 * (`POL-` and the first 4 characters of the id) and the tier labels.
 */
export class CancellationPolicyListQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: 'Only active (enabled) or inactive policies',
    enum: POLICY_STATUS_FILTERS,
  })
  @IsOptional()
  @IsIn(POLICY_STATUS_FILTERS)
  status?: PolicyStatusFilter;
}
