import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Res, UseGuards } from '@nestjs/common';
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
import { CurrentUser } from 'src/decorators/current-user.decorator';
import type { User } from 'src/generated/prisma/client';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CompanyTripsQueryDto, AvailableBusesQueryDto } from 'src/dto/trip-search.dto';
import { RequireAccess } from 'src/decorators/access.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { CreateTripDTO } from 'src/dto/create-trip.dto';
import { companyScopeOf } from 'src/common/company-scope';

@ApiTags('trip')
@ApiBearerAuth('accessToken')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@Controller('trip')
export class TripController {
  constructor(private service: TripService) {}

  @ApiOperation({ summary: 'fetch trips' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('paginate')
  async getTrips(
    @CurrentUser() user: User,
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
    @CurrentUser() user: User,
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
  async getStats(@CurrentUser() user: User) {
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
  async getTripDetail(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string,) {
    const _user = user as unknown as any;
    const companyId = user.companyId ? _user.companyId : _user.companyId;

    return await this.service.getDetail(id, companyId!);
  }

  @Post('create')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Create trip for a company' })
  @ApiBody({
    type: CreateTripDTO,
    description: 'Create a new trip for a company',
  })
  @ApiResponse({ status: 201, description: 'Trip created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async createTrip(@CurrentUser() user: User, @Body() data: CreateTripDTO) {
    const _user = user as unknown as any;
    const companyId = user.companyId ? user.companyId : user.companyId;

    return await this.service.create({
      userId: _user.userId,
      trip: data,
      companyId: companyId!,
    });
  }
}
