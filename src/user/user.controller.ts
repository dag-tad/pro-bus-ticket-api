import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { UserService } from './user.service';
import type { UserActor } from './user.service';
import { ApiOperation } from '@nestjs/swagger';
import { RequireAccess } from 'src/decorators/access.decorator';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { PaginationDto } from 'src/dto/pagination.dto';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { CreateUserDTO } from 'src/dto/create-user.dto';
import { UpdateUserDTO } from 'src/dto/update-user.dto';
import { StaffListQueryDto } from 'src/dto/staff-list-query.dto';
import {
  UpdateDutyStatusDto,
  UpdateUserStatusDto,
} from 'src/dto/update-user-status.dto';
import { DriverLicenseDTO } from 'src/dto/driver-license.dto';

@Controller('user')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class UserController {
  constructor(private userService: UserService) {}

  @ApiOperation({ summary: 'Create user' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Post('create')
  async createUser(
    @CurrentUser() actor: UserActor,
    @Body() data: CreateUserDTO,
  ) {
    // Who may create which user, and in which company: UserService (F10).
    return await this.userService.createUser({ actor, data });
  }

  @ApiOperation({ summary: 'Create user' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Patch('edit/:id')
  async updateUser(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() data: UpdateUserDTO,
  ) {
    // Who may edit which user, and which fields: UserService (F11).
    return await this.userService.updateateUser({ actor, id, data });
  }

  @ApiOperation({ summary: 'fetch users' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('paginate')
  async findAllBusses(
    @CurrentUser() user: AuthUser,
    @Query(new NormalizeQueryPipe()) options: PaginationDto,
  ) {
    const companyId = user.companyId ? user.companyId : options.companyId;
    return await this.userService.findAll({ options, companyId });
  }

  @ApiOperation({ summary: 'count users' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('count')
  async countUsers(
    @CurrentUser() user: AuthUser,
    @Query(new NormalizeQueryPipe()) options: PaginationDto,
  ) {
    const companyId = user.companyId ? user.companyId : options.companyId;
    return await this.userService.countUsers(companyId);
  }

  // ---- The users pages (2026-12-26). A super admin manages the platform's
  // super admins; a company admin the staff of their own company. Declared
  // before ':id' so "staff" is never read as a user id.

  @ApiOperation({ summary: 'users list: search, role and status filters' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('staff')
  async listStaff(
    @CurrentUser() actor: UserActor,
    @Query() query: StaffListQueryDto,
  ) {
    return await this.userService.listStaff(actor, query);
  }

  @ApiOperation({ summary: 'users list cards: counts by status and role' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('staff/stats')
  async staffStats(@CurrentUser() actor: UserActor) {
    return { data: await this.userService.staffStats(actor) };
  }

  @ApiOperation({ summary: "a user's page: account, licence and bus" })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('staff/:id')
  async staffDetail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
  ) {
    return { data: await this.userService.staffDetail(actor, id) };
  }

  @ApiOperation({ summary: 'account and duty status history' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('staff/:id/status-history')
  async staffStatusHistory(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
  ) {
    return { data: await this.userService.staffStatusHistory(actor, id) };
  }

  @ApiOperation({ summary: 'turn sign-in on (Active) or off (Inactive)' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Patch('staff/:id/status')
  async setStaffStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() body: UpdateUserStatusDto,
  ) {
    return {
      data: await this.userService.setStaffStatus(
        actor,
        id,
        body.enabled,
        body.note,
      ),
    };
  }

  @ApiOperation({ summary: "a driver's duty status (recorded, not enforced)" })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Patch('staff/:id/duty-status')
  async setDutyStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() body: UpdateDutyStatusDto,
  ) {
    return {
      data: await this.userService.setDutyStatus(
        actor,
        id,
        body.status,
        body.note,
      ),
    };
  }

  @ApiOperation({ summary: "edit a driver's licence" })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Patch('staff/:id/license')
  async updateDriverLicense(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() body: DriverLicenseDTO,
  ) {
    return {
      data: await this.userService.updateDriverLicense(actor, id, body),
    };
  }

  @ApiOperation({ summary: 'user detail by id' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get(':id')
  async getUserDetail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
  ) {
    return await this.userService.getUserDetail(actor, id);
  }

  @ApiOperation({ summary: 'user detail by phone' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('phone/:phone')
  async getUserByPhone(
    @CurrentUser() user: AuthUser,
    @Param('phone') id: string,
    // A company admin always searches their own company; a super admin names one.
    @Query('companyId', new ParseUUIDPipe({ optional: true }))
    _companyId?: string,
  ) {
    const companyId = user.companyId ? user.companyId : (_companyId ?? '');

    return await this.userService.getUserByPhone(id, companyId);
  }

  @ApiOperation({ summary: 'update user status' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Patch('status/:id')
  async updateUserStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
  ) {
    return await this.userService.updateUserStatus(actor, id);
  }
}
