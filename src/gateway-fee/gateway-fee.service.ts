import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CreateGatewayFeeDTO,
  UpdateGatewayFeeDTO,
} from 'src/dto/gateway-fee.dto';
import { Prisma } from 'src/generated/prisma/client';
import {
  CommissionType,
  type PaymentGatewayName,
} from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import {
  auditActor,
  type UserRef,
  userIdOf,
  recordAudit,
} from 'src/audit/audit-log';

/**
 * Payment gateway processing fees (decisions 2026-12-29), managed by the
 * platform admin. At most one fee per gateway is enabled; checkout shows the
 * enabled fee of the gateway in use (enabledGatewayFee). The fee is for the
 * payer's information only: it is not part of the booking total, commission
 * or payout.
 */

const feeSelect = {
  id: true,
  gateway: true,
  type: true,
  value: true,
  description: true,
  enabled: true,
  createdById: true,
  updatedById: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.GatewayFeeSelect;

type FeeRow = Prisma.GatewayFeeGetPayload<{ select: typeof feeSelect }>;

export type GatewayFeeResponse = Omit<FeeRow, 'value'> & { value: string };

function toResponse(fee: FeeRow): GatewayFeeResponse {
  return { ...fee, value: formatDecimal(fee.value) };
}

function assertValidValue(type: CommissionType, value: Prisma.Decimal) {
  if (value.isNegative()) {
    throw new BadRequestException('The fee value cannot be negative.');
  }
  if (type === CommissionType.percentage && value.greaterThan(100)) {
    throw new BadRequestException('A percentage fee cannot be more than 100.');
  }
}

function isUniqueViolation(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

const RACE_MESSAGE =
  'Another fee of the same gateway was enabled at the same time. Please try again.';

type Replaced = {
  id: string;
  gateway: PaymentGatewayName;
  type: CommissionType;
  value: Prisma.Decimal;
};

/**
 * Disables the enabled fee(s) of `gateway` other than `exceptId`, so the fee
 * being enabled is the only one. Returns what it disabled, for `auditReplaced`.
 */
async function disableOthers(
  tx: Prisma.TransactionClient,
  gateway: PaymentGatewayName,
  exceptId: string | null,
  userId: string,
): Promise<Replaced[]> {
  const others = await tx.gatewayFee.findMany({
    where: {
      gateway,
      enabled: true,
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    select: { id: true, gateway: true, type: true, value: true },
  });
  if (others.length > 0) {
    await tx.gatewayFee.updateMany({
      where: { id: { in: others.map((fee) => fee.id) } },
      data: { enabled: false, updatedById: userId },
    });
  }
  return others;
}

/** One audit entry per fee `disableOthers` switched off, naming the fee that replaced it. */
async function auditReplaced(
  tx: Prisma.TransactionClient,
  replaced: Replaced[],
  replacedBy: string,
  actor: UserRef,
) {
  for (const fee of replaced) {
    await recordAudit(tx, {
      actor: auditActor(actor),
      action: 'gateway_fee.updated',
      entityType: 'gateway_fee',
      entityId: fee.id,
      details: {
        gateway: fee.gateway,
        type: fee.type,
        value: formatDecimal(fee.value),
        enabled: false,
        replacedBy,
      },
    });
  }
}

@Injectable()
export class GatewayFeeService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every gateway fee: by gateway, the enabled one first, newest next. */
  async findAll(): Promise<GatewayFeeResponse[]> {
    const fees = await this.prisma.gatewayFee.findMany({
      select: feeSelect,
      orderBy: [
        { gateway: 'asc' },
        { enabled: 'desc' },
        { createdAt: 'desc' },
        { id: 'asc' },
      ],
    });
    return fees.map(toResponse);
  }

  async create(
    data: CreateGatewayFeeDTO,
    actor: UserRef,
  ): Promise<GatewayFeeResponse> {
    const userId = userIdOf(actor);
    const gateway = data.gateway as PaymentGatewayName;
    const type = data.type as string as CommissionType;
    const value = new Prisma.Decimal(String(data.value));
    assertValidValue(type, value);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const replaced = data.enabled
          ? await disableOthers(tx, gateway, null, userId)
          : [];

        const fee = await tx.gatewayFee.create({
          data: {
            gateway,
            type,
            value,
            description: data.description.trim(),
            enabled: data.enabled ?? false,
            createdById: userId,
          },
          select: feeSelect,
        });
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'gateway_fee.created',
          entityType: 'gateway_fee',
          entityId: fee.id,
          details: {
            gateway,
            type,
            value: formatDecimal(fee.value),
            enabled: fee.enabled,
          },
        });
        await auditReplaced(tx, replaced, fee.id, actor);
        return toResponse(fee);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException(RACE_MESSAGE);
      throw error;
    }
  }

  async update(
    id: string,
    data: UpdateGatewayFeeDTO,
    actor: UserRef,
  ): Promise<GatewayFeeResponse> {
    const userId = userIdOf(actor);
    const existing = await this.prisma.gatewayFee.findUnique({
      where: { id },
      select: { id: true, gateway: true, type: true, value: true },
    });
    if (!existing) {
      throw new NotFoundException(`Gateway fee with id = ${id} not found.`);
    }

    const type = (data.type as string as CommissionType) ?? existing.type;
    const value =
      data.value === undefined
        ? existing.value
        : new Prisma.Decimal(String(data.value));
    assertValidValue(type, value);
    const note = data.note?.trim();

    try {
      return await this.prisma.$transaction(async (tx) => {
        const replaced = data.enabled
          ? await disableOthers(tx, existing.gateway, id, userId)
          : [];

        const fee = await tx.gatewayFee.update({
          where: { id },
          data: {
            type: data.type === undefined ? undefined : type,
            value: data.value === undefined ? undefined : value,
            description: data.description?.trim(),
            enabled: data.enabled,
            updatedById: userId,
          },
          select: feeSelect,
        });
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'gateway_fee.updated',
          entityType: 'gateway_fee',
          entityId: id,
          details: {
            gateway: fee.gateway,
            type: fee.type,
            value: formatDecimal(fee.value),
            enabled: fee.enabled,
            ...(note ? { note } : {}),
          },
        });
        await auditReplaced(tx, replaced, id, actor);
        return toResponse(fee);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException(RACE_MESSAGE);
      throw error;
    }
  }
}
