import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { CancelTripDto, UpdateTripDto } from 'src/dto/update-trip.dto';
import type { ScopeActor } from 'src/common/company-scope';
import { BookingCancellationService } from './booking-cancellation.service';
import { TripChangesService } from './trip-changes.service';

/**
 * Trip edits, cancellation and deletion (audit F40), by the trip's company
 * admins (any company for a super admin), as for trip creation. Another
 * company's trip is 404. Served under /trip next to TripController; these
 * live in the booking module because they change bookings, seats and refunds.
 */
@ApiTags('trip')
@ApiBearerAuth('accessToken')
@Controller('trip')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@RequireAccess(
  [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
  [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
)
export class TripChangesController {
  constructor(
    private readonly changes: TripChangesService,
    private readonly cancellations: BookingCancellationService,
  ) {}

  @ApiOperation({
    summary:
      'Edit a trip. With bookings: driver, bus (with every booked seat) and times only; passengers are told of a new departure.',
  })
  @Patch(':id')
  async update(
    @CurrentUser() user: ScopeActor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateTripDto,
  ) {
    return await this.changes.update(user, id, body);
  }

  @ApiOperation({
    summary:
      'Cancel a trip before departure: every booking is cancelled, paid ones with the full amount refunded (collected at the company).',
  })
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  async cancel(
    @CurrentUser() user: ScopeActor & { userId?: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CancelTripDto,
  ) {
    return await this.cancellations.cancelTrip(user, id, body.reason);
  }

  @ApiOperation({
    summary: 'Delete a trip that never had a booking; cancel any other.',
  })
  @Delete(':id')
  async remove(
    @CurrentUser() user: ScopeActor,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return await this.changes.remove(user, id);
  }
}
