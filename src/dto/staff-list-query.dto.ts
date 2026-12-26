import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsIn, IsOptional } from 'class-validator';
import { ROLE } from 'src/enums/role.enum';
import { PaginationDto } from './pagination.dto';

/**
 * What the users pages show for a user: the account (Inactive when sign-in is
 * off) and, for a driver whose account is on, the driver's duty status.
 */
export const STAFF_STATUSES = [
  'ACTIVE',
  'INACTIVE',
  'ON_LEAVE',
  'SUSPENDED',
] as const;
export type StaffStatus = (typeof STAFF_STATUSES)[number];

/** The users list: search by name, phone or email; filter by role and status. */
export class StaffListQueryDto extends PaginationDto {
  @ApiPropertyOptional({ enum: ROLE })
  @IsOptional()
  @IsEnum(ROLE)
  role?: ROLE;

  @ApiPropertyOptional({ enum: STAFF_STATUSES })
  @IsOptional()
  @IsIn(STAFF_STATUSES)
  status?: StaffStatus;
}
