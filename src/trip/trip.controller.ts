import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { TripService } from './trip.service';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { PaginationDto } from 'src/dto/pagination.dto';
import {
  CompanyTripsQueryDto,
  AvailableBusesQueryDto,
} from 'src/dto/trip-search.dto';
import { RequireAccess } from 'src/decorators/access.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { CreateTripDTO } from 'src/dto/create-trip.dto';
import { companyScopeOf } from 'src/common/company-scope';
import { TripPortalService } from './trip-portal.service';
import {
  TripListQueryDto,
  UpdateTripLiveStatusDto,
} from 'src/dto/trip-portal.dto';

/**
 * Decision 2026-12-27: the super admin and passengers read every company's
 * trips; company staff read their own company's (crew details are left out
 * for passengers: TripPortalService). Only a company admin writes.
 */
const READERS = {
  realms: [
    REALM.SYSTEM,
    REALM.TRANSPORT_COMPANY,
    REALM.PASSANGER,
    REALM.PROXY_BOOKER,
  ],
  roles: [
    ROLE.SUPER_ADMIN,
    ROLE.COMPANY_ADMIN,
    ROLE.SALES,
    ROLE.DRIVER,
    ROLE.CONDUCTOR,
    ROLE.CHECKER,
    ROLE.PASSANGER,
  ],
};

@ApiTags('trip')
@ApiBearerAuth('accessToken')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@Controller('trip')
export class TripController {
  constructor(
    private service: TripService,
    private portal: TripPortalService,
  ) {}

  @ApiOperation({
    summary:
      'Trip pages: trips by latest departure, searched and filtered by status (scoped to the reader)',
  })
  @RequireAccess(READERS.realms, READERS.roles)
  @Get('list')
  async list(@CurrentUser() user: AuthUser, @Query() query: TripListQueryDto) {
    return await this.portal.list(user, query);
  }

  @ApiOperation({
    summary: 'Trip pages: the summary cards (scoped to the reader)',
  })
  @RequireAccess(READERS.realms, READERS.roles)
  @Get('overview')
  async overview(@CurrentUser() user: AuthUser) {
    return { data: await this.portal.overview(user) };
  }

  @ApiOperation({
    summary:
      'Register and edit forms: your active routes, active buses with their driver, and conductors',
  })
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @Get('form-options')
  async formOptions(@CurrentUser() user: AuthUser) {
    if (!user.companyId) {
      throw new ForbiddenException('Your account is not linked to a company.');
    }
    return { data: await this.portal.formOptions(user.companyId) };
  }

  @ApiOperation({ summary: 'Trip pages: one trip (scoped to the reader)' })
  @RequireAccess(READERS.realms, READERS.roles)
  @Get('view/:id')
  async view(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { data: await this.portal.view(user, id) };
  }

  @ApiOperation({
    summary:
      'Manage Trip: set your open trip scheduled, on time or delayed (with minutes, reason and optional SMS)',
  })
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @Patch(':id/status')
  async setStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateTripLiveStatusDto,
  ) {
    return { data: await this.portal.setLiveStatus(user, id, body) };
  }

  @ApiOperation({ summary: 'fetch trips' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('paginate')
  async getTrips(
    @CurrentUser() user: AuthUser,
    @Query() options: CompanyTripsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    // F48: the body stays the list the web app reads; the paging is in headers.
    const { data, meta } = await this.service.findAllTrips(
      options,
      user.companyId ?? undefined,
    );
    res.setHeader('X-Total-Count', String(meta.totalItems));
    res.setHeader('X-Page', String(meta.page));
    res.setHeader('X-Limit', String(meta.limit));
    res.setHeader('X-Total-Pages', String(meta.totalPages));
    return data;
  }

  @ApiOperation({ summary: 'fetch busses' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('busses')
  async getBusses(
    @CurrentUser() user: AuthUser,
    @Query() options: AvailableBusesQueryDto, // F56: validated and converted
  ) {
    const _user = user as unknown as any;
    const companyId = _user.companyId ? _user.companyId : _user.companyId;

    return await this.service.findAllBusses(options, companyId);
  }

  // F35: `stats` must be declared before `:id`, or `GET /trip/stats` is
  // routed to `:id` and its ParseUUIDPipe rejects "stats" with 400.
  @ApiOperation({ summary: 'fetch trip stat' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('stats')
  async getStats(@CurrentUser() user: AuthUser) {
    // F35: a super admin (no company) sees every company's trips; passing
    // their null companyId to Prisma was a 500.
    return await this.service.getStats(companyScopeOf(user));
  }

  @ApiOperation({ summary: 'fetch trip detail' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get(':id')
  async getTripDetail(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    const _user = user as unknown as any;
    const companyId = user.companyId ? _user.companyId : _user.companyId;

    return await this.service.getDetail(id, companyId!);
  }

  @Post('create')
  // Decision 2026-12-27: only a company admin creates trips, for their own company.
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: 'Create trip for a company' })
  @ApiBody({
    type: CreateTripDTO,
    description: 'Create a new trip for a company',
  })
  @ApiResponse({ status: 201, description: 'Trip created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async createTrip(@CurrentUser() user: AuthUser, @Body() data: CreateTripDTO) {
    const _user = user as unknown as any;
    const companyId = user.companyId ? user.companyId : user.companyId;

    return await this.service.create({
      userId: _user.userId,
      trip: data,
      companyId: companyId!,
    });
  }
}
