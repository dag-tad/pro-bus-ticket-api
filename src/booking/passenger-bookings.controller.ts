import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { REALM } from 'src/enums/realm.enum';
import { CancelSeatsDto } from 'src/dto/cancel-booking.dto';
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
      'What cancelling the whole booking would refund now (contact phone only); nothing is changed',
  })
  async quoteGuestCancellation(
    @GuestPhone() phone: string,
    @Param('reference') reference: string,
  ) {
    return {
      data: await this.cancellations.quoteVerifiedContactCancellation(
        reference,
        phone,
      ),
    };
  }

  @Post('guest/mine/:reference/cancel')
  @UseGuards(GuestSessionGuard)
  @ApiHeader(guestHeader)
  @ApiOperation({
    summary:
      'Cancel a booking whose contact phone the session proved (AP03: not a passenger of a proxy booking)',
  })
  async cancelGuestBooking(
    @GuestPhone() phone: string,
    @Param('reference') reference: string,
    @Body() body: CancelSeatsDto,
  ) {
    return {
      data: await this.cancellations.cancelByVerifiedContact(
        reference,
        phone,
        body.seats,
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
  ) {
    return {
      data: await this.cancellations.quoteOwnCancellation(userId, reference),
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
