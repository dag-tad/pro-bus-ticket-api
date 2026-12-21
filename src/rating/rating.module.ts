import { Module } from '@nestjs/common';
import { RatingController } from './rating.controller';
import { RatingService } from './rating.service';

// PrismaService comes from the global PrismaModule.
@Module({
  controllers: [RatingController],
  providers: [RatingService],
})
export class RatingModule {}
