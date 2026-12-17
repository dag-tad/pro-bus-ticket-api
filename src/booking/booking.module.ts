import { Module } from '@nestjs/common';
import { BookingController } from './booking.controller';
import { BookingService } from './booking.service';
import { SeatInventoryService } from './seat-inventory.service';

@Module({
  exports: [BookingService],
  controllers: [BookingController],
  providers: [BookingService, SeatInventoryService],
})
export class BookingModule {}
