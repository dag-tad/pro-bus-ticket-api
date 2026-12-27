import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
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
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { PaginationDto } from 'src/dto/pagination.dto';
import { DriverService } from './driver.service';
import { CreateDriverDTO } from 'src/dto/create-driver.dto';
import { AssignDriverToBusDTO } from 'src/dto/assign-driver-to-bus.dto';
import { DriverStatus } from 'src/enums/driver-status.enum';
import { UpdateDriverStatusSchema } from 'src/dto/update-driver-status.dto';
import { companyScopeOf } from 'src/common/company-scope';
import { DriverAssignmentService } from './driver-assignment.service';
import { AssignBusDriverDto } from 'src/dto/assign-bus-driver.dto';

@ApiTags('drivers')
@ApiBearerAuth('accessToken')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@Controller('drivers')
export class DriverController {
  constructor(
    private service: DriverService,
    private assignments: DriverAssignmentService,
  ) {}

  // User decisions 2026-12-27: only a company admin assigns, changes and removes
  // a bus's driver, for their own company; every change is audited.
  @ApiOperation({
    summary: "Your company's drivers and buses, with who drives which bus",
  })
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @Get('assignments')
  async assignmentOverview(@CurrentUser() user: AuthUser) {
    return { data: await this.assignments.overview(user) };
  }

  @ApiOperation({
    summary:
      "Put a driver on your bus (the driver's previous bus and the bus's previous driver are released; scheduled trips keep their driver)",
  })
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @Put('assignments/bus/:busId')
  async assignBusDriver(
    @CurrentUser() user: AuthUser,
    @Param('busId', ParseUUIDPipe) busId: string,
    @Body() body: AssignBusDriverDto,
  ) {
    return {
      data: await this.assignments.assign(user, busId, body.driverId),
    };
  }

  @ApiOperation({ summary: "Remove your bus's driver" })
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @Delete('assignments/bus/:busId')
  async removeBusDriver(
    @CurrentUser() user: AuthUser,
    @Param('busId', ParseUUIDPipe) busId: string,
  ) {
    return { data: await this.assignments.remove(user, busId) };
  }

  @ApiOperation({ summary: 'fetch drivers' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('paginate')
  async paginate(
    @CurrentUser() user: AuthUser,
    @Query(new NormalizeQueryPipe()) options: PaginationDto,
  ) {
    const _user = user as unknown as any;
    const result = await this.service.paginate(_user.companyId!, options);

    const _result = result.data.map((item: any) => {
      return {
        id: item.id,
        userId: item.userId,
        licenseNumber: item.licenseNumber,
        licenseClass: item.licenseClass,
        status: item.status,
        drivingLicensIssuedOn: item.drivingLicensIssuedOn,
        drivingLicenseExpresOn: item.drivingLicenseExpresOn,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        firstName: item.user.firstName,
        lastName: item.user.lastName,
        email: item.user.email,
        phone: item.user.phone,
        profilePictureUrl: item.profilePictureUrl,
        assignedBus: item.assignedBus,
      };
    });

    return { data: _result, meta: result.meta };
  }

  @ApiOperation({ summary: 'count drivers' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('count')
  async countDrivers() {
    // return await this.service.countRoutes();
  }

  @ApiOperation({ summary: 'driver detail' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get(':id')
  async getDriverDetail(@Param('id', ParseUUIDPipe) id: string) {
    // return await this.service.detail(id);
  }

  @Post('create')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Create driver for a company' })
  @ApiBody({
    type: CreateDriverDTO,
    description: 'Create a new driver from an existing company',
  })
  @ApiResponse({ status: 201, description: 'Driver created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async createDriver(
    @CurrentUser() user: AuthUser,
    @Body() data: CreateDriverDTO,
  ) {
    const _user = user as unknown as any;

    // const companyId = user.companyId ? user.companyId : data.companyId;
    return await this.service.createDriver(_user.userId, _user.companyId, data);
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Driver detail' })
  @ApiParam({ name: 'id', description: 'Model id', type: String })
  @ApiResponse({
    status: 200,
    description: 'Driver fetched successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Driver not found.',
  })
  @Get('detail/:id')
  async getDriverById(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ): Promise<{ data: any }> {
    const result = await this.service.getDriverById(id, companyScopeOf(user));

    if (!result) {
      throw new NotFoundException(`Driver with id = ${id} not found.`);
    }

    const activeBusAssignment = result.driverBuses?.find(
      (db) => db.isActive === true,
    );

    return {
      data: {
        id: result.id,
        // companyId and userId were listed here but never loaded, so they were
        // always missing from the response; they are left out explicitly.
        licenseNumber: result.licenseNumber,
        licenseClass: result.licenseClass,
        status: result.status,
        drivingLicensIssuedOn: result.drivingLicensIssuedOn,
        drivingLicenseExpresOn: result.drivingLicenseExpresOn,
        createdAt: result.createdAt,
        updatedAt: result.updatedAt,
        assignedBus: activeBusAssignment,
        firstName: result.user.firstName,
        lastName: result.user.lastName,
        email: result.user.email,
        phone: result.user.phone,
        gender: result.user.gender,
        profilePictureUrl: result.user.profilePictureUrl,
      },
    };
  }

  @Post('assign-bus/:id')
  // Decision 2026-12-27: company admin only (see PUT assignments/bus/:busId).
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: 'Assign a driver to a bus' })
  @ApiBody({
    type: AssignDriverToBusDTO,
    description: 'Assign a driver to a bus',
  })
  @ApiResponse({ status: 201, description: 'Driver assigned successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async assignBus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: AssignDriverToBusDTO,
  ) {
    return await this.service.assignDriverToBus({
      ...data,
      driverId: id,
      companyId: companyScopeOf(user),
      actor: user,
    });
  }

  @Patch('status/:id')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Update driver status' })
  @ApiBody({
    type: UpdateDriverStatusSchema,
    description: 'Update driver status',
  })
  @ApiResponse({
    status: 201,
    description: 'Driver status updated successfully',
  })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async updateStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: UpdateDriverStatusSchema,
  ) {
    // Super admin: every company (an empty id means no filter in the service).
    const companyId = companyScopeOf(user) ?? '';

    return await this.service.updateStatus({
      companyId,
      driverId: id,
      status: data.status as DriverStatus,
    });
  }
}
