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
  UseGuards,
} from '@nestjs/common';
import {
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
} from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { RequireAccess } from 'src/decorators/access.decorator';
import {
  CreatePlatformFeeDTO,
  UpdatePlatformFeeDTO,
} from 'src/dto/platform-fee.dto';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { companyScopeOf } from 'src/common/company-scope';
import {
  EffectiveFeeResponse,
  PlatformFeeResponse,
  PlatformFeeService,
} from './platform-fee.service';

/** Passenger service fees: platform administrators only (SRD AD02). */
@Controller('platform-fee')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
export class PlatformFeeController {
  constructor(private readonly service: PlatformFeeService) {}

  @Get('list')
  @ApiOperation({ summary: 'List passenger service fees' })
  @ApiQuery({
    name: 'companyId',
    required: false,
    description: "Only this company's fees",
  })
  async findAll(
    @Query('companyId', new ParseUUIDPipe({ optional: true }))
    companyId?: string,
  ): Promise<{ data: PlatformFeeResponse[] }> {
    return { data: await this.service.findAll(companyId) };
  }

  /** A company admin sees only the fee in effect for their own company. */
  @Get('mine')
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({
    summary: "The service fee in effect for the caller's company",
  })
  async findMine(
    @CurrentUser() user: AuthUser,
  ): Promise<{ data: EffectiveFeeResponse }> {
    const companyId = companyScopeOf(user);
    if (!companyId) {
      throw new ForbiddenException('Your account is not linked to a company.');
    }
    return { data: await this.service.findEffective(companyId) };
  }

  @Post('create')
  @ApiOperation({ summary: 'Create a passenger service fee' })
  @ApiBody({ type: CreatePlatformFeeDTO })
  @ApiResponse({ status: 201, description: 'Fee created.' })
  @ApiResponse({ status: 400, description: 'Invalid value.' })
  @ApiResponse({ status: 404, description: 'Company not found.' })
  async create(
    @CurrentUser() user: AuthUser,
    @Body() data: CreatePlatformFeeDTO,
  ): Promise<{ data: PlatformFeeResponse }> {
    return { data: await this.service.create(data, user) };
  }

  @Patch('edit/:id')
  @ApiOperation({ summary: 'Change or enable/disable a passenger service fee' })
  @ApiParam({ name: 'id', description: 'fee id', type: String })
  @ApiBody({ type: UpdatePlatformFeeDTO })
  @ApiResponse({ status: 404, description: 'Fee not found.' })
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: UpdatePlatformFeeDTO,
  ): Promise<{ data: PlatformFeeResponse }> {
    return { data: await this.service.update(id, data, user) };
  }
}
