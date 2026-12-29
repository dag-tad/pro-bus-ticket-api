import { Prisma } from 'src/generated/prisma/client';
import type {
  CommissionType,
  PaymentGatewayName,
} from 'src/generated/prisma/enums';

/** A gateway's enabled processing fee: percent of the amount paid, or ETB per payment. */
export type GatewayFeeRate = { type: CommissionType; value: Prisma.Decimal };

type GatewayFeeReader = { gatewayFee: Prisma.TransactionClient['gatewayFee'] };

/**
 * The enabled fee of `gateway`, or null when none is enabled (then checkout
 * shows no gateway fee). At most one is enabled (UQ_gateway_fees_enabled_gateway).
 */
export async function enabledGatewayFee(
  db: GatewayFeeReader,
  gateway: PaymentGatewayName,
): Promise<GatewayFeeRate | null> {
  return db.gatewayFee.findFirst({
    where: { gateway, enabled: true },
    select: { type: true, value: true },
  });
}
