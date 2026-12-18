import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { SeatInventoryService } from './seat-inventory.service';
import { HoldExpiryScheduler } from './hold-expiry.scheduler';
import { BookingLookupLimiter } from './lookup-limiter';

@Module({
  exports: [BookingService],
  controllers: [BookingController],
  providers: [
    BookingService,
    SeatInventoryService,
    HoldExpiryScheduler,
    BookingLookupLimiter,
  ],
})
export class BookingModule {}
