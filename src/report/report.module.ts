import { Module } from '@nestjs/common';
import { ReportController } from './report.controller';
import { ReportService } from './report.service';

// PrismaService comes from the global PrismaModule.
@Module({
  controllers: [ReportController],
  providers: [ReportService],
})
export class ReportModule {}
