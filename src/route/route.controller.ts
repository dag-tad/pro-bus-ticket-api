import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { CreateRouteDto } from 'src/dto/create-route.dto';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import {
  RouteOperations,
  RouteRecord,
  RouteService,
  RouteStats,
  RouteStatusHistoryEntry,
} from './route.service';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { RouteListQueryDto } from 'src/dto/route-list-query.dto';
import { UpdateRouteStatusDto } from 'src/dto/update-route-status.dto';
import { companyScopeOf } from 'src/common/company-scope';

@ApiTags('route')
@ApiBearerAuth('accessToken')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@Controller('routes')
export class RouteController {
  constructor(private service: RouteService) {}

  @ApiOperation({ summary: 'fetch routes' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('paginate')
  async paginate(
    @CurrentUser() user: AuthUser,
    @Query(new NormalizeQueryPipe()) options: RouteListQueryDto,
  ) {
    return await this.service.getRoutes(options, companyScopeOf(user));
  }

  @ApiOperation({ summary: 'count users' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('count')
  async countUsers(@CurrentUser() user: AuthUser) {
    return await this.service.countRoutes(companyScopeOf(user));
  }

  @ApiOperation({
    summary:
      'Route counts (total, active, inactive) with the average fare and distance',
  })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('stats')
  async routeStats(
    @CurrentUser() user: AuthUser,
  ): Promise<{ data: RouteStats }> {
    return { data: await this.service.routeStats(companyScopeOf(user)) };
  }

  @ApiOperation({
    summary:
      "A route's status history, newest first: status changes and notes, then its registration",
  })
  @ApiParam({ name: 'id', description: 'Route id', type: String })
  @ApiResponse({ status: 404, description: 'Route not found.' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get(':id/status-history')
  async routeStatusHistory(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<{ data: RouteStatusHistoryEntry[] }> {
    return {
      data: await this.service.routeStatusHistory(id, companyScopeOf(user)),
    };
  }

  @ApiOperation({
    summary:
      "A route's trips: upcoming ones, the buses on them, and the last 30 days' occupancy",
  })
  @ApiParam({ name: 'id', description: 'Route id', type: String })
  @ApiResponse({ status: 404, description: 'Route not found.' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get(':id/operations')
  async routeOperations(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<{ data: RouteOperations }> {
    return {
      data: await this.service.routeOperations(id, companyScopeOf(user)),
    };
  }

  @ApiOperation({ summary: 'route detail' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get(':id')
  async getRouteDetail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return await this.service.getRouteDetail(id, companyScopeOf(user));
  }

  @Post('create')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Create route for a company' })
  @ApiBody({
    type: CreateRouteDto,
    description: 'Create a new route from an existing model',
  })
  @ApiResponse({ status: 201, description: 'Route created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async createRoute(
    @CurrentUser() user: AuthUser,
    @Body() data: CreateRouteDto,
  ) {
    const companyId = companyScopeOf(user) ?? data.companyId;

    const result = await this.service.create({
      userId: { userId: user.userId, role: user.role },
      companyId: companyId!,
      route: data,
    });

    return result;
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Toggle route status' })
  @ApiParam({ name: 'id', description: 'route id', type: String })
  @ApiResponse({
    status: 200,
    description: 'Route status changed successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Route not found.',
  })
  @Patch('status/:id')
  async toggleRouteStatus(
    @CurrentUser() user: AuthUser & { userId: string },
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<RouteRecord | null> {
    return await this.service.toggleRouteStatus(
      id,
      { userId: user.userId, role: user.role },
      companyScopeOf(user),
    );
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({
    summary:
      'Set the route status, with an optional note; an inactive route takes no new trips',
  })
  @ApiParam({ name: 'id', description: 'route id', type: String })
  @ApiResponse({ status: 404, description: 'Route not found.' })
  @ApiResponse({
    status: 409,
    description: 'The route already has that status and no note was sent.',
  })
  @Patch(':id/status')
  async setRouteStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: UpdateRouteStatusDto,
  ): Promise<{ data: RouteRecord }> {
    const result = await this.service.setRouteStatus(
      id,
      { userId: user.userId, role: user.role },
      data.isActive,
      companyScopeOf(user),
      data.note,
    );
    if (!result) {
      throw new NotFoundException(`Route with id = ${id} not found.`);
    }
    return { data: result };
  }

  @Patch(':id')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Update route for a company' })
  @ApiBody({
    type: CreateRouteDto,
    description: 'Update a new route from an existing model',
  })
  @ApiResponse({ status: 200, description: 'Route updated successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async updateRoute(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() data: CreateRouteDto,
  ) {
    // The caller's scope (F16): the controller worked it out but never used it.
    const companyId = companyScopeOf(user);

    return await this.service.update({
      userId: { userId: user.userId, role: user.role },
      id,
      route: data,
      companyId,
    });
  }
}
