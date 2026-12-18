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
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { PaginationDto } from 'src/dto/pagination.dto';
import type { User } from 'src/generated/prisma/client';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { CreateUserDTO } from 'src/dto/create-user.dto';
import { UpdateUserDTO } from 'src/dto/update-user.dto ';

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
    @CurrentUser() user: User,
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
    @CurrentUser() user: User,
    @Query(new NormalizeQueryPipe()) options: PaginationDto,
  ) {
    const companyId = user.companyId ? user.companyId : options.companyId;
    return await this.userService.countUsers(companyId);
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
    @CurrentUser() user: User,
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
