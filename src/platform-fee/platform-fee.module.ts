import { Module } from '@nestjs/common';
import { PlatformFeeController } from './platform-fee.controller';
import { PlatformFeeService } from './platform-fee.service';

@Module({
  controllers: [PlatformFeeController],
  providers: [PlatformFeeService],
})
export class PlatformFeeModule {}
