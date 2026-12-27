import { Module } from '@nestjs/common';
import { TripService } from './trip.service';
import { TripController } from './trip.controller';
import { TripPortalService } from './trip-portal.service';

@Module({
  providers: [TripService, TripPortalService],
  controllers: [TripController],
  exports: [TripService],
})
export class TripModule {}
