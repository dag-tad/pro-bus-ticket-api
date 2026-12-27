import { Module } from '@nestjs/common';
import { DriverService } from './driver.service';
import { DriverController } from './driver.controller';
import { DriverAssignmentService } from './driver-assignment.service';

// PrismaService comes from the global PrismaModule.
@Module({
  providers: [DriverService, DriverAssignmentService],
  controllers: [DriverController],
  exports: [DriverService],
})
export class DriverModule {}
