import { Module } from '@nestjs/common';
import { BusService } from './bus.service';
import { BusController } from './bus.controller';

// PrismaService comes from the global PrismaModule.
@Module({
  providers: [BusService],
  controllers: [BusController],
  exports: [BusService],
})
export class BusModule {}
