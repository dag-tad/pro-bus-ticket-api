import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import {
  AssignConductorDto,
  BoardingCredentialDto,
  BoardingPageQueryDto,
  BoardingScheduleQueryDto,
} from 'src/dto/boarding.dto';
import { BoardingService } from './boarding.service';
import type { CrewActor } from './boarding.service';

const CREW = [ROLE.DRIVER, ROLE.CONDUCTOR, ROLE.CHECKER];

/**
 * Boarding (audit F30): the trip's assigned driver and conductor, and the
 * company's admins. Trips outside that are 404.
 */
@ApiTags('boarding')
@ApiBearerAuth('accessToken')
@Controller('boarding')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class BoardingController {
  constructor(private readonly boarding: BoardingService) {}

  @Get('trips')
  @RequireAccess([REALM.TRANSPORT_COMPANY], CREW)
  @ApiOperation({ summary: 'Open trips the crew member is assigned to' })
  async trips(
    @CurrentUser() actor: CrewActor,
    @Query() query: BoardingPageQueryDto,
  ) {
    return await this.boarding.listCrewTrips(actor, query);
  }

  @Get('schedule')
  @RequireAccess([REALM.TRANSPORT_COMPANY], CREW)
  @ApiOperation({
    summary:
      'Driver app: your trips of every status departing on Ethiopian days from..to (at most 31)',
  })
  async schedule(
    @CurrentUser() actor: CrewActor,
    @Query() query: BoardingScheduleQueryDto,
  ) {
    return await this.boarding.schedule(actor, query.from, query.to);
  }

  @Get('dashboard')
  @RequireAccess([REALM.TRANSPORT_COMPANY], CREW)
  @ApiOperation({
    summary:
      'Driver app: your completed trips and boarded passengers (total and this month) and duty status',
  })
  async dashboard(@CurrentUser() actor: CrewActor) {
    return { data: await this.boarding.dashboard(actor) };
  }

  @Post('trips/:tripId/depart')
  @HttpCode(HttpStatus.OK)
  @RequireAccess([REALM.TRANSPORT_COMPANY], [...CREW, ROLE.COMPANY_ADMIN])
  @ApiOperation({
    summary: 'Start the departure of the trip (before marking it arrived)',
  })
  async depart(
    @CurrentUser() actor: CrewActor,
    @Param('tripId', ParseUUIDPipe) tripId: string,
  ) {
    return { data: await this.boarding.departTrip(actor, tripId) };
  }

  @Get('trips/:tripId/manifest')
  @RequireAccess([REALM.TRANSPORT_COMPANY], [...CREW, ROLE.COMPANY_ADMIN])
  @ApiOperation({
    summary:
      'Passengers of the trip: phone, booking reference and the last two digits of each ticket number',
  })
  async manifest(
    @CurrentUser() actor: CrewActor,
    @Param('tripId', ParseUUIDPipe) tripId: string,
    @Query() query: BoardingPageQueryDto,
  ) {
    return await this.boarding.getManifest(actor, tripId, query);
  }

  @Post('trips/:tripId/verify')
  @HttpCode(HttpStatus.OK)
  @RequireAccess([REALM.TRANSPORT_COMPANY], [...CREW, ROLE.COMPANY_ADMIN])
  @ApiOperation({
    summary: 'Look up a QR token or ticket number without boarding',
  })
  async verify(
    @CurrentUser() actor: CrewActor,
    @Param('tripId', ParseUUIDPipe) tripId: string,
    @Body() body: BoardingCredentialDto,
  ) {
    return await this.boarding.verify(actor, tripId, body);
  }

  @Post('trips/:tripId/board')
  @HttpCode(HttpStatus.OK)
  @RequireAccess([REALM.TRANSPORT_COMPANY], [...CREW, ROLE.COMPANY_ADMIN])
  @ApiOperation({
    summary: 'Board the passenger of a QR token or ticket number',
  })
  async board(
    @CurrentUser() actor: CrewActor,
    @Param('tripId', ParseUUIDPipe) tripId: string,
    @Body() body: BoardingCredentialDto,
  ) {
    return await this.boarding.board(actor, tripId, body);
  }

  @Post('trips/:tripId/complete')
  @HttpCode(HttpStatus.OK)
  @RequireAccess([REALM.TRANSPORT_COMPANY], [...CREW, ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: 'Mark the trip completed after departure' })
  async complete(
    @CurrentUser() actor: CrewActor,
    @Param('tripId', ParseUUIDPipe) tripId: string,
  ) {
    return await this.boarding.completeTrip(actor, tripId);
  }

  @Put('trips/:tripId/conductor')
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: 'Assign (or remove) the conductor of a trip' })
  async assignConductor(
    @CurrentUser() actor: CrewActor,
    @Param('tripId', ParseUUIDPipe) tripId: string,
    @Body() body: AssignConductorDto,
  ) {
    return await this.boarding.assignConductor(actor, tripId, body.conductorId);
  }
}
