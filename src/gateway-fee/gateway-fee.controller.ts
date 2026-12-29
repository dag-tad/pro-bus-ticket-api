import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBody, ApiOperation, ApiParam, ApiResponse } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { RequireAccess } from 'src/decorators/access.decorator';
import {
  CreateGatewayFeeDTO,
  UpdateGatewayFeeDTO,
} from 'src/dto/gateway-fee.dto';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { GatewayFeeResponse, GatewayFeeService } from './gateway-fee.service';

/** Payment gateway processing fees: platform administrators only. */
@Controller('gateway-fee')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
export class GatewayFeeController {
  constructor(private readonly service: GatewayFeeService) {}

  @Get('list')
  @ApiOperation({ summary: 'List payment gateway fees' })
  async findAll(): Promise<{ data: GatewayFeeResponse[] }> {
    return { data: await this.service.findAll() };
  }

  @Post('create')
  @ApiOperation({ summary: 'Create a payment gateway fee' })
  @ApiBody({ type: CreateGatewayFeeDTO })
  @ApiResponse({ status: 201, description: 'Fee created.' })
  @ApiResponse({ status: 400, description: 'Invalid value.' })
  @ApiResponse({ status: 409, description: 'Enabled at the same time.' })
  async create(
    @CurrentUser() user: AuthUser,
    @Body() data: CreateGatewayFeeDTO,
  ): Promise<{ data: GatewayFeeResponse }> {
    return { data: await this.service.create(data, user) };
  }

  @Patch('edit/:id')
  @ApiOperation({ summary: 'Change or enable/disable a payment gateway fee' })
  @ApiParam({ name: 'id', description: 'fee id', type: String })
  @ApiBody({ type: UpdateGatewayFeeDTO })
  @ApiResponse({ status: 404, description: 'Fee not found.' })
  async update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() data: UpdateGatewayFeeDTO,
  ): Promise<{ data: GatewayFeeResponse }> {
    return { data: await this.service.update(id, data, user) };
  }
}
