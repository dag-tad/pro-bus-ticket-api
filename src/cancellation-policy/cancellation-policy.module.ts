import { Module } from '@nestjs/common';
import { CancellationPolicyService } from './cancellation-policy.service';
import { CancellationPolicyController } from './cancellation-policy.controller';

@Module({
  providers: [CancellationPolicyService],
  controllers: [CancellationPolicyController],
})
export class CancellationPolicyModule {}
