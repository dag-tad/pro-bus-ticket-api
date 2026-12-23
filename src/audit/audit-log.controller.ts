import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { AuditLogQueryDto } from 'src/dto/audit-log.dto';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { AuditLogService } from './audit-log.service';

/** F51: the audit log, read only. */
@ApiTags('audit-logs')
@ApiBearerAuth('accessToken')
@Controller('audit-logs')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class AuditLogController {
  constructor(private readonly service: AuditLogService) {}

  @Get()
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({
    summary:
      'Audit log, newest first. Super admin: every company; company admin: their own.',
  })
  list(@CurrentUser() user: AuthUser, @Query() query: AuditLogQueryDto) {
    return this.service.list(user, query);
  }
}
