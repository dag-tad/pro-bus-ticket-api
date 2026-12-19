import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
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
  SalesCancelRequestDto,
  SalesDashboardQueryDto,
  SalesPageQueryDto,
  SalesTripQueryDto,
} from 'src/dto/sales.dto';
import { SalesService } from './sales.service';
import type { SalesActor } from './sales.service';

/** Company sales staff (audit F31): their own company only. */
@ApiTags('sales')
@ApiBearerAuth('accessToken')
@Controller('sales')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.SALES])
export class SalesController {
  constructor(private readonly sales: SalesService) {}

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
}
