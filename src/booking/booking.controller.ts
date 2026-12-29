import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { OptionalAccessTokenJWTGuard } from 'src/auth/guard/optional-access-token-jwt.guard';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { REALM } from 'src/enums/realm.enum';
import { BookingService } from './booking.service';
import { BookingCancellationService } from './booking-cancellation.service';
import {
  CancelConfirmDto,
  CancelRequestDto,
  CancelSeatsDto,
} from 'src/dto/cancel-booking.dto';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse } from '@nestjs/swagger';
import { CreateBookingDTO } from 'src/dto/create-booking.dto';
import { PaymentCallbackDTO } from 'src/dto/payment-callback.dto';
import { MyBookingsQueryDto } from 'src/dto/saved-passenger.dto';
import { SearchTripsQueryDto } from 'src/dto/trip-search.dto';
import {
  OperatorsQueryDto,
  PopularRoutesQueryDto,
} from 'src/dto/discovery.dto';
import { DiscoveryService } from './discovery.service';

type ServiceResult<K extends keyof BookingService> = BookingService[K] extends (
  ...args: never[]
) => Promise<infer R>
  ? R
  : never;

@Controller('booking')
export class BookingController {
  constructor(
    private service: BookingService,
    private cancellations: BookingCancellationService,
    private discovery: DiscoveryService,
  ) {}

  @Get('popular-routes')
  @ApiOperation({
    summary:
      'Public: routes with bookable trips in the next 7 days, most booked in the last 30 days first, with the trip count and lowest fare',
  })
  async popularRoutes(@Query() query: PopularRoutesQueryDto) {
    return await this.discovery.popularRoutes(query.limit);
  }

  @Get('operators')
  @ApiOperation({
    summary:
      'Public: active companies, best rated first, with their rating and bus classes',
  })
  async operators(@Query() query: OperatorsQueryDto) {
    return await this.discovery.operators(query.limit);
  }

  @Get('search')
  @ApiOperation({
    summary:
      'Bookable trips on a route and Ethiopian day: filters, sort (price, departure, arrival, rating) and paging (F48)',
  })
  async searchTrip(
    @Query() options: SearchTripsQueryDto,
  ): Promise<ServiceResult<'searchTrips'>> {
    return await this.service.searchTrips(options);
  }

  @Get('cancellation-policy/:id')
  async getCancellationPolicyByCompanyId(
    @Query(new NormalizeQueryPipe())
    @Param('id', ParseUUIDPipe)
    id: string,
  ): Promise<{
    data: ServiceResult<'getCancellationPolicyByCompanyId'>;
  }> {
    const result = await this.service.getCancellationPolicyByCompanyId(id);

    if (!result) {
      return { data: null };
    }

    return { data: result };
  }

  @Get('/trip/detail/:id')
  async getTripDetail(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: ServiceResult<'getTripDetail'> }> {
    const result = await this.service.getTripDetail(id);

    if (!result) {
      throw new NotFoundException(`Trip not found.`);
    }

    return { data: result };
  }

  @Get('mine')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
  @ApiOperation({
    summary:
      "The signed-in passenger's bookings, for themselves and for others (F28); savedPassengerId narrows them to one saved passenger (F42)",
  })
  async getMyBookings(
    @CurrentUser('userId') userId: string,
    @Query() options: MyBookingsQueryDto,
  ) {
    return await this.service.getMyBookings(userId, options);
  }

  @Get('mine/:id')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
  @ApiOperation({
    summary:
      "One of the signed-in passenger's bookings by id, with each passenger's ticket number and QR token (F28)",
  })
  async getMyBooking(
    @CurrentUser('userId') userId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return { data: await this.service.getMyBooking(userId, id) };
  }

  @Post('mine/:reference/cancel')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
  @ApiOperation({
    summary:
      'Cancel one of your bookings, whole or chosen seats (F29); a paid seat gets a refund to collect from the company',
  })
  async cancelOwnBooking(
    @CurrentUser('userId') userId: string,
    @Param('reference') reference: string,
    @Body() body: CancelSeatsDto,
  ) {
    return {
      data: await this.cancellations.cancelOwnBooking(
        userId,
        reference,
        body.seats,
      ),
    };
  }

  @Post('cancel/request')
  @ApiOperation({
    summary:
      "Cancel by reference, step 1: a code to the booking's contact phone (F29)",
  })
  async requestCancellation(@Body() body: CancelRequestDto) {
    return await this.cancellations.requestCancellationCode(
      body.reference,
      body.phone,
    );
  }

  @Post('cancel/confirm')
  @ApiOperation({
    summary: 'Cancel by reference, step 2: the code and the seats (F29)',
  })
  async confirmCancellation(@Body() body: CancelConfirmDto) {
    return {
      data: await this.cancellations.confirmCancellation(
        body.reference,
        body.phone,
        body.otp,
        body.seats,
      ),
    };
  }

  @Get('status/:id')
  @ApiOperation({
    summary:
      'Status of a booking by its id, for the page StarPay returns to (no personal data)',
  })
  async getBookingStatus(@Param('id', new ParseUUIDPipe()) id: string) {
    return { data: await this.service.getBookingStatus(id) };
  }

  @Get('lookup')
  @ApiOperation({
    summary:
      'Look up a booking by its reference and a phone number (contact or passenger)',
  })
  @ApiQuery({ name: 'reference', required: true, example: 'BT-7KQ2M9XA' })
  @ApiQuery({
    name: 'phone',
    required: true,
    description:
      "The booking's contact phone (every passenger) or a passenger's own phone (that passenger)",
  })
  async lookupBookingByReference(
    @Query('reference') reference: string,
    @Query('phone') phone: string,
  ) {
    return {
      data: await this.service.lookupBookingByReference(reference, phone),
    };
  }

  @Get('/detail/:bookingNumber')
  @ApiOperation({
    summary: 'Look up a ticket by its number and the passenger phone',
  })
  @ApiQuery({
    name: 'phone',
    required: true,
    description:
      'Phone number of the passenger who holds the ticket (numbers are unique per trip only)',
  })
  async getBookingDetailByBookingNumber(
    @Param('bookingNumber') bookingNumber: string,
    @Query('phone') phone: string,
  ): Promise<{ data: any }> {
    const result = await this.service.getBookingDetailByBookingNumber(
      bookingNumber,
      phone,
    );

    if (!result) {
      throw new NotFoundException(`Booking not found.`);
    }

    return { data: result };
  }

  @Post('create')
  @ApiOperation({ summary: 'Make booking' })
  @ApiBody({
    type: CreateBookingDTO,
    description: 'Make booking',
  })
  @ApiResponse({ status: 201, description: 'Booking created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @UseGuards(OptionalAccessTokenJWTGuard)
  async createTrip(
    @Body() data: CreateBookingDTO,
    @CurrentUser() user: { userId?: string; realm?: string } | null,
  ) {
    const result = await this.service.createBooking(data, user);

    return result;
  }

  @Post('payment-callback')
  async paymentCallback(@Body() data: PaymentCallbackDTO) {
    return await this.service.starpayCallback(data);
  }

  @Post('chapa-webhook')
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Chapa's payment webhook: only merchant_reference is read; Chapa's verify API decides the outcome",
  })
  async chapaWebhook(@Body() body: unknown) {
    return await this.service.chapaWebhook(body);
  }
}
