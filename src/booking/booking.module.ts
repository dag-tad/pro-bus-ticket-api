import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { SeatInventoryService } from './seat-inventory.service';
import { HoldExpiryScheduler } from './hold-expiry.scheduler';

@Module({
  exports: [BookingService],
  controllers: [BookingController],
  providers: [BookingService, SeatInventoryService, HoldExpiryScheduler],
})
export class BookingModule {}
