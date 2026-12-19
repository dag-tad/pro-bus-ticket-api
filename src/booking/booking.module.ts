import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { SeatInventoryService } from './seat-inventory.service';
import { HoldExpiryScheduler } from './hold-expiry.scheduler';
import { BookingLookupLimiter } from './lookup-limiter';
import { BookingCancellationService } from './booking-cancellation.service';
import { RefundController } from './refund.controller';
import { BoardingController } from './boarding.controller';
import { BoardingService } from './boarding.service';

@Module({
  exports: [BookingService],
  controllers: [BookingController, RefundController, BoardingController],
  providers: [
    BookingService,
    SeatInventoryService,
    HoldExpiryScheduler,
    BookingLookupLimiter,
    BookingCancellationService,
    BoardingService,
  ],
})
export class BookingModule {}
