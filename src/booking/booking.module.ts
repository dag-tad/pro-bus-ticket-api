import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { SeatInventoryService } from './seat-inventory.service';
import { HoldExpiryScheduler } from './hold-expiry.scheduler';
import { BookingLookupLimiter } from './lookup-limiter';
import { BookingCancellationService } from './booking-cancellation.service';
import { RefundController } from './refund.controller';

@Module({
  exports: [BookingService],
  controllers: [BookingController, RefundController],
  providers: [
    BookingService,
    SeatInventoryService,
    HoldExpiryScheduler,
    BookingLookupLimiter,
    BookingCancellationService,
  ],
})
export class BookingModule {}
