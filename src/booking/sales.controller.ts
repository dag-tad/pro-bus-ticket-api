import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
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
  SalesBookingDto,
  SalesCancelConfirmDto,
  SalesCancelQuoteQueryDto,
  SalesCancelRequestDto,
  SalesDashboardQueryDto,
  SalesPageQueryDto,
  SalesShiftCloseDto,
  SalesTicketLookupQueryDto,
  SalesTripQueryDto,
} from 'src/dto/sales.dto';
import { ResendTicketDto } from 'src/dto/guest-bookings.dto';
import { PassengerBookingsService } from './passenger-bookings.service';
import { SalesService } from './sales.service';
import { SalesShiftService } from './sales-shift.service';
import type { SalesActor } from './sales.service';

/** Company sales staff (audit F31): their own company only. */
@ApiTags('sales')
@ApiBearerAuth('accessToken')
@Controller('sales')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.SALES])
export class SalesController {
  constructor(
    private readonly sales: SalesService,
    private readonly shifts: SalesShiftService,
    private readonly passengerBookings: PassengerBookingsService,
  ) {}

  @Get('trips')
  @ApiOperation({ summary: "The company's open trips that have not departed" })
  async trips(
    @CurrentUser() actor: SalesActor,
    @Query() query: SalesTripQueryDto,
  ) {
    return await this.sales.listTrips(actor, query);
  }

  @Post('bookings')
  @ApiOperation({
    summary:
      'Counter sale: StarPay (USSD push to the customer) or cash (confirmed at once)',
  })
  async createBooking(
    @CurrentUser() actor: SalesActor,
    @Body() body: SalesBookingDto,
  ) {
    return await this.sales.createBooking(actor, body);
  }

  @Get('bookings/cancel/quote')
  @ApiOperation({
    summary:
      "Before cancelling: a company booking's seats and the refund now; nothing is changed",
  })
  async cancelQuote(
    @CurrentUser() actor: SalesActor,
    @Query() query: SalesCancelQuoteQueryDto,
  ) {
    return {
      data: await this.sales.quoteCancellation(
        actor,
        query.reference,
        query.seats?.split(',').map((s) => s.trim()),
      ),
    };
  }

  @Get('shift')
  @ApiOperation({
    summary:
      "Today's shift: sales, cancellations, cash refunds paid and the handover once closed",
  })
  async shift(@CurrentUser() actor: SalesActor) {
    return { data: await this.shifts.summary(actor) };
  }

  @Post('shift/close')
  @ApiOperation({
    summary:
      'Close today and hand over the cash drawer (once a day): counted vs expected cash',
  })
  async closeShift(
    @CurrentUser() actor: SalesActor,
    @Body() body: SalesShiftCloseDto,
  ) {
    return { data: await this.shifts.close(actor, body) };
  }

  @Post('bookings/cancel/request')
  @ApiOperation({
    summary:
      "Cancel a paid booking of the company, step 1: a code to the booking's contact phone",
  })
  async cancelRequest(
    @CurrentUser() actor: SalesActor,
    @Body() body: SalesCancelRequestDto,
  ) {
    return await this.sales.requestCancellationCode(actor, body.reference);
  }

  @Post('bookings/cancel/confirm')
  @ApiOperation({
    summary:
      'Cancel, step 2: the code the booker received; refund under the company policy',
  })
  async cancelConfirm(
    @CurrentUser() actor: SalesActor,
    @Body() body: SalesCancelConfirmDto,
  ) {
    return await this.sales.confirmCancellation(
      actor,
      body.reference,
      body.otp,
      body.seats,
      body.reason,
    );
  }

  @Get('dashboard')
  @ApiOperation({
    summary:
      'Tickets sold and their fare (no service fee) for a period, by payment',
  })
  async dashboard(
    @CurrentUser() actor: SalesActor,
    @Query() query: SalesDashboardQueryDto,
  ) {
    return await this.sales.dashboard(actor, query);
  }

  @Get('bookings')
  @ApiOperation({ summary: 'The bookings the sales person made, newest first' })
  async myBookings(
    @CurrentUser() actor: SalesActor,
    @Query() query: SalesPageQueryDto,
  ) {
    return await this.sales.listMyBookings(actor, query);
  }

  @Get('bookings/:reference')
  @ApiOperation({
    summary:
      'One booking the sales person made, with its full ticket numbers (issued-ticket page)',
  })
  async myBooking(
    @CurrentUser() actor: SalesActor,
    @Param('reference') reference: string,
  ) {
    return { data: await this.sales.getMyBooking(actor, reference) };
  }

  @Post('bookings/:reference/resend')
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Send a seat's ticket SMS again, for a paid sale the sales person made (10-minute cooldown, 3 a day)",
  })
  async resendTicket(
    @CurrentUser() actor: SalesActor,
    @Param('reference') reference: string,
    @Body() body: ResendTicketDto,
  ) {
    const seller = this.sales.seller(actor);
    return {
      data: await this.passengerBookings.resendForSeller(
        { ...seller, role: actor.role },
        reference,
        body.seat,
      ),
    };
  }

  @Get('tickets/lookup')
  @ApiOperation({
    summary:
      'Find a ticket of the company by reference or 6-digit number and a phone; numbers masked',
  })
  async lookupTicket(
    @CurrentUser() actor: SalesActor,
    @Query() query: SalesTicketLookupQueryDto,
  ) {
    return { data: await this.sales.lookupTicket(actor, query) };
  }
}
