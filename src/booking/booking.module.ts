import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { SeatInventoryService } from './seat-inventory.service';
import { HoldExpiryScheduler } from './hold-expiry.scheduler';
import { BookingLookupLimiter } from './lookup-limiter';
import { BookingCancellationService } from './booking-cancellation.service';
import { DiscoveryService } from './discovery.service';
import { RefundController } from './refund.controller';
import { BoardingController } from './boarding.controller';
import { BoardingService } from './boarding.service';
import { SalesController } from './sales.controller';
import { SalesService } from './sales.service';
import { SalesShiftService } from './sales-shift.service';
import { TripChangesController } from './trip-changes.controller';
import { TripChangesService } from './trip-changes.service';
import { SavedPassengersController } from './saved-passengers.controller';
import { SavedPassengersService } from './saved-passengers.service';
import { StarPayClient } from './starpay.client';
import { ChapaClient } from './chapa.client';
import { PassengerBookingsController } from './passenger-bookings.controller';
import { PassengerBookingsService } from './passenger-bookings.service';
import { GuestSessionGuard, GuestSessions } from './guest-session';

@Module({
  exports: [BookingService],
  controllers: [
    BookingController,
    RefundController,
    BoardingController,
    SalesController,
    TripChangesController,
    SavedPassengersController,
    PassengerBookingsController,
  ],
  providers: [
    BookingService,
    SeatInventoryService,
    HoldExpiryScheduler,
    BookingLookupLimiter,
    BookingCancellationService,
    DiscoveryService,
    BoardingService,
    SalesService,
    SalesShiftService,
    TripChangesService,
    SavedPassengersService,
    StarPayClient,
    ChapaClient,
    PassengerBookingsService,
    GuestSessions,
    GuestSessionGuard,
  ],
})
export class BookingModule {}
