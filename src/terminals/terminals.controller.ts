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
  TerminalResponse,
  TerminalsService,
  type TerminalOperators,
  type TerminalStats,
  type TerminalStatusHistoryEntry,
} from './terminals.service';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import {
  ApiBearerAuth,
  ApiBody,
  ApiOperation,
  ApiParam,
  ApiResponse,
} from '@nestjs/swagger';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import type { User } from 'src/generated/prisma/client';
import { CreateTerminalDTO } from 'src/dto/create-terminal.dto';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { TerminalListQueryDto } from 'src/dto/terminal-list-query.dto';
import { UpdateTerminalDTO } from 'src/dto/update-terminal.dto';
import { UpdateTerminalStatusDto } from 'src/dto/update-terminal-status.dto';
import type { UserActor } from 'src/user/user.service';

// Without the guards the @RequireAccess rules below were never checked, so
// anyone could create, edit and disable terminals (audit F15).
@Controller('terminals')
@ApiBearerAuth('accessToken')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class TerminalsController {
  constructor(private service: TerminalsService) {}

  @ApiOperation({ summary: 'fetch terminals' })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get('paginate')
  async findAllTerminals(
    @CurrentUser('userId') user: User,
    @Query(new NormalizeQueryPipe()) options: TerminalListQueryDto,
  ) {
    return await this.service.findAllTerminals(options);
  }

  @ApiOperation({ summary: 'Terminals directory summary (super admin)' })
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @Get('stats')
  async terminalStats(): Promise<{ data: TerminalStats }> {
    return { data: await this.service.terminalStats() };
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Terminal detail' })
  @ApiParam({ name: 'id', description: 'Terminal id', type: String })
  @ApiResponse({
    status: 200,
    description: 'Terminal detail fetched successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Terminal not found.',
  })
  @Get('detail/:id')
  async getTerminalById(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: TerminalResponse }> {
    const result = await this.service.getTerminalById(id);

    if (!result) {
      throw new NotFoundException(`Terminal with id = ${id} not found.`);
    }

    return { data: result };
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Terminal detail' })
  @ApiParam({ name: 'id', description: 'Terminal id', type: String })
  @ApiResponse({
    status: 200,
    description: 'Terminal detail fetched successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Terminal not found.',
  })
  @Get('city/:id')
  async getTerminalsByCityIdId(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: TerminalResponse[] }> {
    const result = await this.service.getTerminalsByCityId(id);

    if (!result) {
      throw new NotFoundException(`Terminal with id = ${id} not found.`);
    }

    return { data: result };
  }

  @Post('create')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Create terminal' })
  @ApiBody({
    type: CreateTerminalDTO,
    description: 'Create a new terminal from an existing model',
  })
  @ApiResponse({ status: 201, description: 'Terminal created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async createTerminal(
    @CurrentUser() actor: UserActor,
    @Body() data: CreateTerminalDTO,
  ) {
    return await this.service.create(data, actor);
  }

  @Patch(':id')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Update terminal for a company' })
  @ApiBody({
    type: UpdateTerminalDTO,
    description: 'Update terminal for a company',
  })
  @ApiResponse({ status: 201, description: 'Terminal updated successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async updateTerminal(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() data: UpdateTerminalDTO,
  ) {
    return await this.service.update(id, data, actor);
  }

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Toggle terminal status' })
  @ApiParam({ name: 'id', description: 'Terminal id', type: String })
  @ApiResponse({
    status: 200,
    description: 'Terminal status changed successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Terminal not found.',
  })
  @Patch('status/:id')
  async toggleTerminalStatus(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: TerminalResponse }> {
    const result = await this.service.toggleTerminalStatus(id);

    if (!result) {
      throw new NotFoundException(`Terminal with id = ${id} not found.`);
    }

    return { data: result };
  }

  // Declared after `PATCH status/:id`, so that route keeps its paths.
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary: 'Set a terminal Active or Inactive, with a note (super admin)',
  })
  @ApiParam({ name: 'id', description: 'Terminal id', type: String })
  @ApiResponse({ status: 200, description: 'Status saved; the terminal.' })
  @ApiResponse({ status: 404, description: 'Terminal not found.' })
  @ApiResponse({
    status: 409,
    description: 'Already in that status, and no note was given.',
  })
  @Patch(':id/status')
  async changeTerminalStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() body: UpdateTerminalStatusDto,
  ): Promise<{ data: TerminalResponse }> {
    return {
      data: await this.service.changeTerminalStatus(
        id,
        actor,
        body.isActive,
        body.note,
      ),
    };
  }

  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({ summary: 'Terminal status history (super admin)' })
  @ApiParam({ name: 'id', description: 'Terminal id', type: String })
  @ApiResponse({ status: 404, description: 'Terminal not found.' })
  @Get(':id/status-history')
  async terminalStatusHistory(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: TerminalStatusHistoryEntry[] }> {
    return { data: await this.service.terminalStatusHistory(id) };
  }

  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary:
      'Companies boarding at a terminal and their departures in the next 24 hours (super admin)',
  })
  @ApiParam({ name: 'id', description: 'Terminal id', type: String })
  @ApiResponse({ status: 404, description: 'Terminal not found.' })
  @Get(':id/operators')
  async terminalOperators(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: TerminalOperators }> {
    return { data: await this.service.terminalOperators(id) };
  }
}
