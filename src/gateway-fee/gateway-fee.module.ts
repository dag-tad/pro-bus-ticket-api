import { Module } from '@nestjs/common';
import { GatewayFeeController } from './gateway-fee.controller';
import { GatewayFeeService } from './gateway-fee.service';

@Module({
  controllers: [GatewayFeeController],
  providers: [GatewayFeeService],
})
export class GatewayFeeModule {}
