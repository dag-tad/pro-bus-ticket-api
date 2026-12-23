import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import {
  CreateBroadcastDto,
  NotificationQueryDto,
} from 'src/dto/notification.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { NotificationService } from './notification.service';

/** F44 (CLAUDE.md §7.6, AD07): platform SMS, for the super admin only. */
@Controller('notifications')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
export class NotificationController {
  constructor(private readonly service: NotificationService) {}

  @Get()
  @ApiOperation({
    summary:
      'SMS sent by the platform, newest first; codes and passwords without their text',
  })
  async list(@Query() query: NotificationQueryDto) {
    return await this.service.list(query);
  }

  @Get('broadcasts')
  @ApiOperation({ summary: 'Broadcasts, newest first, with delivery counts' })
  async listBroadcasts(@Query() options: PaginationDto) {
    return await this.service.listBroadcasts(options);
  }

  @Post('broadcasts')
  @ApiOperation({
    summary:
      'Send an SMS to an audience (AD07); queued and sent by the scheduler within a minute',
  })
  async broadcast(
    @CurrentUser() user: AuthUser,
    @Body() body: CreateBroadcastDto,
  ) {
    return { data: await this.service.broadcast(user, body) };
  }

  @Post(':id/resend')
  @ApiOperation({ summary: 'Send a failed message again now' })
  async resend(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return { data: await this.service.resend(id, user) };
  }
}
