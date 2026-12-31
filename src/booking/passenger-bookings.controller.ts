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
import { ApiHeader, ApiOperation } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { REALM } from 'src/enums/realm.enum';
import {
  MyCancelCodeDto,
  MyCancelDto,
  MyCancelQuoteQueryDto,
} from 'src/dto/cancel-booking.dto';
import {
  GuestCodeRequestDto,
  GuestCodeVerifyDto,
  ResendTicketDto,
} from 'src/dto/guest-bookings.dto';
import { BookingCancellationService } from './booking-cancellation.service';
import {
  GUEST_SESSION_HEADER,
  GuestPhone,
  GuestSessionGuard,
  GuestSessionToken,
} from './guest-session';
import { PassengerBookingsService } from './passenger-bookings.service';

/** `seats=12,13` → ["12", "13"]; omitted → every seat the caller may cancel. */
const seatsOf = (seats?: string) =>
  seats === undefined
    ? undefined
    : seats
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

const guestHeader = {
  name: GUEST_SESSION_HEADER,
  required: true,
  description: 'The token POST /booking/guest/verify returned',
};

/**
 * My bookings (user decisions 2026-12-29): the guest code and session, and
 * the card actions (refund preview, cancel, resend ticket) for a guest
 * session and for the signed-in booker.
 */
@Controller('booking')
export class PassengerBookingsController {
  constructor(
    private readonly service: PassengerBookingsService,
    private readonly cancellations: BookingCancellationService,
  ) {}

  // ---------------------------------------------------------------- guest

  @Post('guest/code')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'My bookings without an account, step 1: a phone or a booking reference; an SMS code if bookings match (same reply either way)',
  })
  async requestGuestCode(@Body() body: GuestCodeRequestDto) {
    return await this.service.requestGuestCode(body);
  }

  @Post('guest/verify')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Step 2: the SMS code; returns a 30-minute guest session token for the phone it was sent to',
  })
  async verifyGuestCode(@Body() body: GuestCodeVerifyDto) {
    return { data: await this.service.verifyGuestCode(body) };
  }

  @Get('guest/mine')
  @UseGuards(GuestSessionGuard)
  @ApiHeader(guestHeader)
  @ApiOperation({
    summary:
      "The guest session phone's bookings: every passenger where it is the contact phone, its own seats where it is a passenger's",
  })
  async listGuestBookings(@GuestPhone() phone: string) {
    return await this.service.listGuestBookings(phone);
  }

  @Get('guest/mine/:reference/cancel-quote')
  @UseGuards(GuestSessionGuard)
  @ApiHeader(guestHeader)
  @ApiOperation({
    summary:
      'What cancelling would refund now: the whole booking or chosen seats as its contact, your own seats as a passenger; nothing is changed',
  })
  async quoteGuestCancellation(
    @GuestPhone() phone: string,
    @Param('reference') reference: string,
    @Query() query: MyCancelQuoteQueryDto,
  ) {
    return {
      data: await this.cancellations.quoteMyCancellation(
        { kind: 'guest', phone },
        reference,
        seatsOf(query.seats),
      ),
    };
  }

  @Post('guest/mine/:reference/cancel-code')
  @HttpCode(200)
  @UseGuards(GuestSessionGuard)
  @ApiHeader(guestHeader)
  @ApiOperation({
    summary:
      "Cancel step 1: a code by SMS, to the contact phone, or to one passenger's phone for that seat alone (user decision 2026-12-31)",
  })
  async requestGuestCancelCode(
    @GuestPhone() phone: string,
    @Param('reference') reference: string,
    @Body() body: MyCancelCodeDto,
  ) {
    return {
      data: await this.cancellations.requestMyCancellationCode(
        { kind: 'guest', phone },
        reference,
        body.seats,
      ),
    };
  }

  @Post('guest/mine/:reference/cancel')
  @UseGuards(GuestSessionGuard)
  @ApiHeader(guestHeader)
  @ApiOperation({
    summary:
      'Cancel step 2: the SMS code for these seats; the contact may cancel any seat, a passenger their own',
  })
  async cancelGuestBooking(
    @GuestPhone() phone: string,
    @Param('reference') reference: string,
    @Body() body: MyCancelDto,
  ) {
    return {
      data: await this.cancellations.confirmMyCancellation(
        { kind: 'guest', phone },
        reference,
        body.code,
        body.seats,
        body.reason,
      ),
    };
  }

  @Post('guest/mine/:reference/resend')
  @HttpCode(200)
  @UseGuards(GuestSessionGuard)
  @ApiHeader(guestHeader)
  @ApiOperation({
    summary:
      "Send a seat's ticket SMS again (any seat as the contact phone, the session's own seat otherwise)",
  })
  async resendGuestTicket(
    @GuestPhone() phone: string,
    @Param('reference') reference: string,
    @Body() body: ResendTicketDto,
  ) {
    return {
      data: await this.service.resendForGuest(phone, reference, body.seat),
    };
  }

  @Post('guest/sign-out')
  @HttpCode(204)
  @ApiHeader({ ...guestHeader, required: false })
  @ApiOperation({ summary: 'End the guest session' })
  async endGuestSession(@GuestSessionToken() token: unknown) {
    await this.service.endGuestSession(token);
  }

  // ---------------------------------------------------------------- signed in

  @Get('mine/:reference/cancel-quote')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
  @ApiOperation({
    summary:
      'What cancelling one of your bookings would refund now; nothing is changed',
  })
  async quoteOwnCancellation(
    @CurrentUser('userId') userId: string,
    @Param('reference') reference: string,
    @Query() query: MyCancelQuoteQueryDto,
  ) {
    return {
      data: await this.cancellations.quoteMyCancellation(
        { kind: 'booker', userId },
        reference,
        seatsOf(query.seats),
      ),
    };
  }

  @Post('mine/:reference/cancel-code')
  @HttpCode(200)
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
  @ApiOperation({
    summary:
      "Cancel step 1: a code by SMS, to the contact phone, or to one passenger's phone for that seat alone (user decision 2026-12-31)",
  })
  async requestOwnCancelCode(
    @CurrentUser('userId') userId: string,
    @Param('reference') reference: string,
    @Body() body: MyCancelCodeDto,
  ) {
    return {
      data: await this.cancellations.requestMyCancellationCode(
        { kind: 'booker', userId },
        reference,
        body.seats,
      ),
    };
  }

  @Post('mine/:reference/cancel')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
  @ApiOperation({
    summary:
      'Cancel step 2: the SMS code for these seats (whole or chosen seats, F29); a paid seat gets a refund to collect from the company',
  })
  async cancelOwnBooking(
    @CurrentUser('userId') userId: string,
    @Param('reference') reference: string,
    @Body() body: MyCancelDto,
  ) {
    return {
      data: await this.cancellations.confirmMyCancellation(
        { kind: 'booker', userId },
        reference,
        body.code,
        body.seats,
        body.reason,
      ),
    };
  }

  @Post('mine/:reference/resend')
  @HttpCode(200)
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
  @ApiOperation({
    summary: "Send a seat's ticket SMS again, for one of your bookings",
  })
  async resendOwnTicket(
    @CurrentUser('userId') userId: string,
    @Param('reference') reference: string,
    @Body() body: ResendTicketDto,
  ) {
    return {
      data: await this.service.resendForBooker(userId, reference, body.seat),
    };
  }
}
