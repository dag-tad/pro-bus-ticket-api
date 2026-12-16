import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString } from 'class-validator';

/**
 * StarPay payment callback body. `status` is kept as a free string on purpose:
 * every callback is acknowledged (we do not rely on StarPay retrying), so an
 * unexpected status is recorded and ignored by the service instead of being
 * rejected with 400.
 */
export class PaymentCallbackDTO {
  @ApiProperty({ description: 'StarPay order id', example: 'ORD-123' })
  @IsString()
  @IsNotEmpty()
  billRefNo: string;

  @ApiProperty({ description: 'Payment status', example: 'PAID' })
  @IsString()
  @IsNotEmpty()
  status: string;
}
