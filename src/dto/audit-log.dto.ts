import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID } from 'class-validator';
import { AUDIT_ACTIONS, AUDIT_ENTITY_TYPES } from 'src/audit/audit-log';
import { PaginationDto } from './pagination.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

/** F51: filters for the audit log; newest entries first. */
export class AuditLogQueryDto extends PaginationDto {
  @ApiPropertyOptional({ enum: AUDIT_ACTIONS })
  @Transform(trim)
  @IsOptional()
  @IsIn(AUDIT_ACTIONS)
  action?: string;

  @ApiPropertyOptional({ enum: AUDIT_ENTITY_TYPES })
  @Transform(trim)
  @IsOptional()
  @IsIn(AUDIT_ENTITY_TYPES)
  entityType?: string;

  @ApiPropertyOptional()
  @Transform(trim)
  @IsOptional()
  @IsUUID()
  entityId?: string;

  @ApiPropertyOptional({ description: 'The user who acted' })
  @Transform(trim)
  @IsOptional()
  @IsUUID()
  actorId?: string;

  @ApiPropertyOptional({
    description: 'On or after this Ethiopian day (YYYY-MM-DD)',
  })
  @Transform(trim)
  @IsOptional()
  @IsString()
  from?: string;

  @ApiPropertyOptional({
    description: 'On or before this Ethiopian day (YYYY-MM-DD)',
  })
  @Transform(trim)
  @IsOptional()
  @IsString()
  to?: string;
}
