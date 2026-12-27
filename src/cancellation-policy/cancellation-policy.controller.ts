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
  CancellationPolicyResponse,
  CancellationPolicyService,
  CancellationPolicyStats,
} from './cancellation-policy.service';
import { ApiBody, ApiOperation, ApiParam, ApiResponse } from '@nestjs/swagger';
import { CreateCancellationPolicyDTO } from 'src/dto/cancellation-policy-tier.dto';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { RequireAccess } from 'src/decorators/access.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { UpdateCancellationPolicyDTO } from 'src/dto/update-cancellation-policy.dto';
import { CancellationPolicyListQueryDto } from 'src/dto/cancellation-policy-list-query.dto';
import { UpdateCancellationPolicyStatusDto } from 'src/dto/update-cancellation-policy-status.dto';
import { companyScopeOf } from 'src/common/company-scope';

@Controller('cancellation-policy')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class CancellationPolicyController {
  constructor(private service: CancellationPolicyService) {}

  // User decisions 2026-12-27: sales staff read their own company's policies;
  // the super admin reads every company's (optionally one, by companyId).
  @ApiOperation({ summary: 'fetch cancellation policies' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN, ROLE.SALES],
  )
  @Get('paginate')
  async findAllCancellationPolicies(
    @CurrentUser() user: AuthUser,
    @Query(new NormalizeQueryPipe()) options: CancellationPolicyListQueryDto,
  ) {
    const companyId = companyScopeOf(user) ?? options.companyId;
    return await this.service.findAllCancellationPolicies(options, companyId);
  }

  @ApiOperation({
    summary:
      'Policy counts (total, active, inactive) with the highest refund and the minimum cutoff of the active policies',
  })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN, ROLE.SALES],
  )
  @Get('stats')
  async policyStats(
    @CurrentUser() user: AuthUser,
  ): Promise<{ data: CancellationPolicyStats }> {
    return { data: await this.service.policyStats(companyScopeOf(user)) };
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN, ROLE.SALES],
  )
  @ApiOperation({ summary: 'Cancellation policy detail' })
  @ApiParam({ name: 'id', description: 'policy id', type: String })
  @ApiResponse({
    status: 200,
    description: 'Policy detail fetched successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Policy not found.',
  })
  @Get('detail/:id')
  async getBusModelById(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: CancellationPolicyResponse }> {
    const result = await this.service.getCancellationPolicyById(
      id,
      companyScopeOf(user),
    );

    if (!result) {
      throw new NotFoundException(`Policy with id = ${id} not found.`);
    }

    return { data: result };
  }

  @Post('create')
  @ApiOperation({ summary: 'Create cancellation polic' })
  @ApiBody({
    type: CreateCancellationPolicyDTO,
    description: 'Create cancellation policy',
  })
  // User decision 2026-12-27: only a company admin changes policies, and only
  // their own company's; the super admin lists and views them.
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiResponse({
    status: 201,
    description: 'Cancellation policy created successfully',
  })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async createCancellationPolicy(
    @Body() data: CreateCancellationPolicyDTO,
    @CurrentUser() user: AuthUser,
  ) {
    // F52: a company admin always saves for their own company; a body companyId
    // is ignored (null, the super admin's scope, cannot reach this route).
    const companyId = companyScopeOf(user) ?? undefined;
    const result = await this.service.createCancellationPolicy({
      ...data,
      companyId,
      actor: user,
    });

    return result;
  }

  @Patch('edit/:id')
  // User decision 2026-12-27: only a company admin changes policies, and only
  // their own company's; the super admin lists and views them.
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: 'Update cancellation policy for a company' })
  @ApiBody({
    type: UpdateCancellationPolicyDTO,
    description:
      "A new version of the company's current policy; it replaces it for new bookings",
  })
  @ApiResponse({ status: 200, description: 'The new version of the policy' })
  @ApiResponse({ status: 400, description: 'Invalid tiers' })
  @ApiResponse({
    status: 404,
    description: "Not found, or another company's policy",
  })
  @ApiResponse({
    status: 409,
    description: 'The policy has already been replaced',
  })
  async updateCancellationPolicy(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() data: UpdateCancellationPolicyDTO,
  ) {
    // F52: `id` names the policy; a company admin reaches only their company's policies
    return await this.service.updateCancellationPolicy({
      id,
      companyId: companyScopeOf(user),
      description: data.description,
      tiers: data.tiers,
      actor: user,
    });
  }

  @Patch(':id/status')
  // User decision 2026-12-27: only a company admin changes policies, and only
  // their own company's; the super admin lists and views them.
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({
    summary:
      "Activate or deactivate a policy; activating one deactivates the company's current policy",
  })
  @ApiParam({ name: 'id', description: 'policy id', type: String })
  @ApiResponse({ status: 200, description: 'The policy with its new status' })
  @ApiResponse({
    status: 404,
    description: "Not found, or another company's policy",
  })
  @ApiResponse({
    status: 409,
    description: 'The policy already has that status',
  })
  async setPolicyStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
    @Body() data: UpdateCancellationPolicyStatusDto,
  ): Promise<{ data: CancellationPolicyResponse }> {
    return {
      data: await this.service.setPolicyStatus({
        id,
        enabled: data.enabled,
        note: data.note,
        companyId: companyScopeOf(user),
        actor: user,
      }),
    };
  }
}
