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
  BusDetailResponse,
  BusModelRow,
  BusModelStats,
  BusModelStatusHistoryEntry,
  BusModelUsage,
  BusRow,
  BusService,
  BusStats,
  BusStatusHistoryEntry,
  BusTrips,
} from './bus.service';
import { AccessGuard } from '../auth/guard/access.guard';
import { AccessTokenJWTGuard } from '../auth/guard/access-token-jwt.guard';
import { RequireAccess } from '../decorators/access.decorator';
import { REALM } from '../enums/realm.enum';
import { ROLE } from '../enums/role.enum';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CreateBusModelDTO, UpdateBusModelDTO } from 'src/dto/bus-model.dto';
import { CreateBusDTO } from 'src/dto/create-bus.dto';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { BusListQueryDto } from 'src/dto/bus-list-query.dto';
import { BusModelListQueryDto } from 'src/dto/bus-model-list-query.dto';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { DuplicateBusDTO } from 'src/dto/duplicate-bus.dto';
import { UpdateBusDTO } from 'src/dto/update-bus.dto';
import { UpdateBusStatusDto } from 'src/dto/update-bus-status.dto';
import { UpdateBusModelStatusDto } from 'src/dto/update-bus-model-status.dto';
import type { UserActor } from 'src/user/user.service';
import { companyScopeOf } from 'src/common/company-scope';
import type { ScopeActor } from 'src/common/company-scope';

@ApiTags('bus')
@ApiBearerAuth('accessToken')
@Controller('bus')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class BusController {
  constructor(private busService: BusService) {}

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Bus detail' })
  @ApiParam({ name: 'id', description: 'Bus id', type: String })
  @ApiResponse({
    status: 200,
    description: 'Bus detail fetched successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Bus not found.',
  })
  @Get('detail/:id')
  async getBusById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: ScopeActor,
  ): Promise<{ data: BusDetailResponse }> {
    const result = await this.busService.getBusById(id, companyScopeOf(user));

    if (!result) {
      throw new NotFoundException(`Bus with id = ${id} not found.`);
    }

    return { data: result };
  }

  // Bus models are shared by every company: only a super admin writes them (F16).
  @ApiOperation({ summary: 'Create bus model' })
  @ApiBody({
    type: CreateBusModelDTO,
  })
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @Post('model/create')
  async createBusModel(
    @CurrentUser('userId') id: string,
    @Body() model: CreateBusModelDTO, // F53: validated
  ): Promise<any> {
    return this.busService.createBusModel(model, id);
  }

  @ApiOperation({
    summary:
      'Toggle bus model Active / Inactive (recorded in its status history)',
  })
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @Patch('model/toggle-status/:id')
  async toggleBusModelStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
  ): Promise<any> {
    return await this.busService.toggleBusModelStatus(id, actor);
  }

  // The Manage Model page (decisions 2026-12-25): Active or Inactive, with a note.
  @ApiOperation({
    summary:
      'Set a bus model Active or Inactive, with an optional reason / audit note (super admin). An inactive model takes no new buses.',
  })
  @ApiParam({ name: 'id', description: 'Model id', type: String })
  @ApiBody({ type: UpdateBusModelStatusDto })
  @ApiResponse({ status: 404, description: 'Bus model not found.' })
  @ApiResponse({
    status: 409,
    description: 'The model already has this status and no note was sent.',
  })
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @Patch('model/:id/status')
  async setBusModelStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() body: UpdateBusModelStatusDto,
  ): Promise<{ data: BusModelRow | null }> {
    return {
      data: await this.busService.setBusModelStatus(
        id,
        body.enabled,
        actor,
        body.note,
      ),
    };
  }

  @ApiOperation({
    summary:
      "A bus model's status history, newest first: status changes and notes, then its registration (super admin)",
  })
  @ApiParam({ name: 'id', description: 'Model id', type: String })
  @ApiResponse({ status: 404, description: 'Bus model not found.' })
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @Get('model/:id/status-history')
  async busModelStatusHistory(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: BusModelStatusHistoryEntry[] }> {
    return { data: await this.busService.busModelStatusHistory(id) };
  }

  @ApiOperation({ summary: 'Update bus model' })
  @ApiBody({
    type: UpdateBusModelDTO,
  })
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @Patch('model/:id')
  async updateBusModel(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') userId: string,
    @Body() model: UpdateBusModelDTO, // F53: validated; only the fields sent change
  ): Promise<any> {
    return this.busService.updateBusModel(id, model, userId);
  }

  @ApiOperation({
    summary:
      'Fetch buses: search by bus or plate number, model or maker; filter by model, class and status',
  })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('paginate')
  async findAllBusses(
    @CurrentUser() user: AuthUser,
    @Query(new NormalizeQueryPipe()) options: BusListQueryDto,
  ) {
    return await this.busService.findAllBusses(
      options,
      user.companyId ?? undefined,
    );
  }

  @ApiOperation({
    summary:
      "The fleet summary: buses by status and the models in use (the caller's company; every company for a super admin)",
  })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('stats')
  async busStats(@CurrentUser() user: ScopeActor): Promise<{ data: BusStats }> {
    return { data: await this.busService.busStats(companyScopeOf(user)) };
  }

  @ApiOperation({
    summary:
      "A bus's status history, newest first: status changes and notes, then its registration",
  })
  @ApiParam({ name: 'id', description: 'Bus id', type: String })
  @ApiResponse({ status: 404, description: 'Bus not found.' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get(':id/status-history')
  async busStatusHistory(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: ScopeActor,
  ): Promise<{ data: BusStatusHistoryEntry[] }> {
    return {
      data: await this.busService.busStatusHistory(id, companyScopeOf(user)),
    };
  }

  @ApiOperation({
    summary:
      "A bus's next trips (with their count) and its latest departed or closed trips",
  })
  @ApiParam({ name: 'id', description: 'Bus id', type: String })
  @ApiResponse({ status: 404, description: 'Bus not found.' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get(':id/trips')
  async busTrips(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: ScopeActor,
  ): Promise<{ data: BusTrips }> {
    return { data: await this.busService.busTrips(id, companyScopeOf(user)) };
  }

  @ApiOperation({ summary: 'fetch bus models' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('model/paginate')
  async findAll(
    @Query(new NormalizeQueryPipe()) options: BusModelListQueryDto,
  ) {
    return await this.busService.findAllModels(options);
  }

  // Declared before model/:id, which would otherwise take "stats" as an id.
  @ApiOperation({ summary: 'Bus model catalogue summary (super admin)' })
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @Get('model/stats')
  async busModelStats(): Promise<{ data: BusModelStats }> {
    return { data: await this.busService.busModelStats() };
  }

  // Other companies' fleets: a super admin only.
  @ApiOperation({
    summary: 'Companies and buses using a bus model (super admin)',
  })
  @ApiParam({ name: 'id', description: 'Model id', type: String })
  @ApiResponse({ status: 404, description: 'Bus model not found.' })
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @Get('model/:id/usage')
  async busModelUsage(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: BusModelUsage }> {
    const result = await this.busService.busModelUsage(id);
    if (!result) {
      throw new NotFoundException(`Bus model with id = ${id} not found.`);
    }
    return { data: result };
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Bus model detail' })
  @ApiParam({ name: 'id', description: 'Model id', type: String })
  @ApiResponse({
    status: 200,
    description: 'Bus model detail fetched successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Bus model not found.',
  })
  @Get('model/:id')
  async getBusModelById(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: BusModelRow }> {
    const result = await this.busService.getBusModelById(id);

    if (!result) {
      throw new NotFoundException(`Bus model with id = ${id} not found.`);
    }

    return { data: result };
  }

  @Post('create')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Create bus for a company' })
  @ApiBody({
    type: CreateBusDTO,
    description: 'Create a new bus from an existing model',
  })
  @ApiResponse({ status: 201, description: 'Bus created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async createBus(@CurrentUser() user: AuthUser, @Body() data: CreateBusDTO) {
    const _user = user as unknown as any;
    const companyId = user.companyId ? user.companyId : data.companyId;

    return await this.busService.create({
      userId: _user.userId,
      bus: data,
      companyId: companyId!,
    });
  }

  @Patch(':id')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Update bus for a company' })
  @ApiBody({
    type: UpdateBusDTO,
    description: 'Update bus for a company',
  })
  @ApiResponse({ status: 201, description: 'Bus updated successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async updateBus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() data: UpdateBusDTO,
  ) {
    const _user = user as unknown as any;
    // The caller's scope (F16): a body companyId no longer widens it.
    const companyId = companyScopeOf(user);

    return await this.busService.update({
      id,
      userId: _user.userId,
      bus: data,
      companyId,
    });
  }

  @Post('duplicate')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Duplicate bus' })
  @ApiBody({
    type: DuplicateBusDTO,
    description: 'Duplicate a bus',
  })
  @ApiResponse({ status: 201, description: 'Bus duplicated successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async duplicateBus(
    @CurrentUser() user: AuthUser,
    @Body() data: DuplicateBusDTO,
  ) {
    const _user = user as unknown as any;
    const companyId = companyScopeOf(user) ?? data.companyId;
    return await this.busService.duplicateBus({
      userId: _user.userId,
      bus: data,
      companyId: companyId!,
    });
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({
    summary:
      'Set a bus status, with an optional reason / audit note. A bus that is not active is not put on new trips.',
  })
  @ApiParam({ name: 'id', description: 'Bus id', type: String })
  @ApiBody({ type: UpdateBusStatusDto })
  @ApiResponse({
    status: 409,
    description: 'The bus already has this status and no note was sent.',
  })
  @ApiResponse({
    status: 200,
    description: 'Bus status changed successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Bus not found.',
  })
  @Patch('status/:id')
  async toggleBus(
    @CurrentUser() user: ScopeActor & { userId: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: UpdateBusStatusDto,
  ): Promise<{ data: BusRow }> {
    const result = await this.busService.toggleBusStatus(
      id,
      { userId: user.userId, role: user.role },
      data.status,
      companyScopeOf(user),
      data.note,
    );

    if (!result) {
      throw new NotFoundException(`Bus with id = ${id} not found.`);
    }

    return { data: result };
  }
}
