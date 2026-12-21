import { Module } from '@nestjs/common';
import { NotificationController } from './notification.controller';
import { NotificationScheduler } from './notification.scheduler';
import { NotificationService } from './notification.service';

// PrismaService comes from the global PrismaModule.
@Module({
  controllers: [NotificationController],
  providers: [NotificationService, NotificationScheduler],
})
export class NotificationModule {}
