import {
  Body,
  Controller,
  Get,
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
import { PaginationDto } from 'src/dto/pagination.dto';
import { BookingService } from './booking.service';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { ApiBody, ApiOperation, ApiQuery, ApiResponse } from '@nestjs/swagger';
import { CreateBookingDTO } from 'src/dto/create-booking.dto';
import { PaymentCallbackDTO } from 'src/dto/payment-callback.dto';

type ServiceResult<K extends keyof BookingService> = BookingService[K] extends (
  ...args: never[]
) => Promise<infer R>
  ? R
  : never;

@Controller('booking')
export class BookingController {
  constructor(private service: BookingService) {}

  @Get('search')
  async searchTrip(
    @Query(new NormalizeQueryPipe())
    options: {
      departureCityId: string;
      arrivalCityId: string;
      departureDate: string;
    },
  ): Promise<{ data: ServiceResult<'searchTrips'> }> {
    const result = await this.service.searchTrips(options);

    if (!result) {
      throw new NotFoundException(`Trip not found.`);
    }

    return { data: result };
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
      "The signed-in passenger's bookings, for themselves and for others (F28)",
  })
  async getMyBookings(
    @CurrentUser('userId') userId: string,
    @Query() options: PaginationDto,
  ) {
    return await this.service.getMyBookings(userId, options);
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
}
