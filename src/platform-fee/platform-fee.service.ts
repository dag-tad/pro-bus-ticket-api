import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CreatePlatformFeeDTO,
  UpdatePlatformFeeDTO,
} from 'src/dto/platform-fee.dto';
import { Prisma } from 'src/generated/prisma/client';
import { CommissionType } from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import {
  auditActor,
  type UserRef,
  userIdOf,
  recordAudit,
} from 'src/audit/audit-log';

/**
 * Passenger service fees (audit F05, SRD AD02), managed by the platform admin.
 * A fee is global (companyId null) or for one company. At most one fee per
 * scope is enabled; bookings use the company's enabled fee, else the global
 * one, else none (BookingService.findServiceFee).
 */

const feeSelect = {
  id: true,
  type: true,
  value: true,
  description: true,
  enabled: true,
  companyId: true,
  company: { select: { id: true, name: true } },
  createdById: true,
  updatedById: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PlatformFeeSelect;

type FeeRow = Prisma.PlatformFeeGetPayload<{ select: typeof feeSelect }>;

export type PlatformFeeResponse = Omit<FeeRow, 'value'> & { value: string };

/** The fee a company's bookings use now, and where it comes from. */
export type EffectiveFeeResponse = {
  source: 'company' | 'platform' | 'none';
  fee: Pick<
    PlatformFeeResponse,
    'type' | 'value' | 'description' | 'updatedAt'
  > | null;
};

function toResponse(fee: FeeRow): PlatformFeeResponse {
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

/**
 * Disables the enabled fee(s) of `companyId`'s scope other than `exceptId`,
 * so the fee being enabled is the only one. Returns what it disabled, for
 * `auditReplaced` once the enabled fee's id is known.
 */
async function disableOthers(
  tx: Prisma.TransactionClient,
  companyId: string | null,
  exceptId: string | null,
  userId: string | undefined,
) {
  const others = await tx.platformFee.findMany({
    where: {
      companyId,
      enabled: true,
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    select: { id: true, type: true, value: true },
  });
  if (others.length > 0) {
    await tx.platformFee.updateMany({
      where: { id: { in: others.map((fee) => fee.id) } },
      data: { enabled: false, updatedById: userId },
    });
  }
  return others;
}

/** One audit entry per fee `disableOthers` switched off, naming the fee that replaced it. */
async function auditReplaced(
  tx: Prisma.TransactionClient,
  replaced: { id: string; type: CommissionType; value: Prisma.Decimal }[],
  replacedBy: string,
  companyId: string | null,
  actor: UserRef,
) {
  for (const fee of replaced) {
    await recordAudit(tx, {
      actor: auditActor(actor),
      action: 'platform_fee.updated',
      entityType: 'platform_fee',
      entityId: fee.id,
      companyId,
      details: {
        type: fee.type,
        value: formatDecimal(fee.value),
        enabled: false,
        replacedBy,
      },
    });
  }
}

@Injectable()
export class PlatformFeeService {
  constructor(private readonly prisma: PrismaService) {}

  /** Every fee, global ones first; `companyId` narrows to one company's fees. */
  async findAll(companyId?: string): Promise<PlatformFeeResponse[]> {
    const fees = await this.prisma.platformFee.findMany({
      where: companyId ? { companyId } : {},
      select: feeSelect,
      orderBy: [
        { companyId: { sort: 'asc', nulls: 'first' } },
        { enabled: 'desc' },
        { createdAt: 'desc' },
        { id: 'asc' },
      ],
    });
    return fees.map(toResponse);
  }

  /**
   * The fee in effect for one company, chosen as BookingService.findServiceFee
   * does: its own enabled fee, else the enabled global one, else none.
   */
  async findEffective(companyId: string): Promise<EffectiveFeeResponse> {
    const fees = await this.prisma.platformFee.findMany({
      where: { enabled: true, OR: [{ companyId }, { companyId: null }] },
      select: {
        type: true,
        value: true,
        description: true,
        companyId: true,
        updatedAt: true,
      },
    });
    const own = fees.find((fee) => fee.companyId === companyId);
    const fee = own ?? fees.find((candidate) => candidate.companyId === null);
    if (!fee) return { source: 'none', fee: null };
    return {
      source: own ? 'company' : 'platform',
      fee: {
        type: fee.type,
        value: formatDecimal(fee.value),
        description: fee.description,
        updatedAt: fee.updatedAt,
      },
    };
  }

  async create(
    data: CreatePlatformFeeDTO,
    actor: UserRef,
  ): Promise<PlatformFeeResponse> {
    const userId = userIdOf(actor);
    const type = data.type as string as CommissionType;
    const value = new Prisma.Decimal(String(data.value));
    assertValidValue(type, value);

    const companyId = data.companyId ?? null;
    if (companyId) {
      const company = await this.prisma.transportCompany.findUnique({
        where: { id: companyId },
        select: { id: true },
      });
      if (!company) {
        throw new NotFoundException('The selected company was not found.');
      }
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const replaced = data.enabled
          ? await disableOthers(tx, companyId, null, userId)
          : [];

        const fee = await tx.platformFee.create({
          data: {
            type,
            value,
            description: data.description,
            companyId,
            enabled: data.enabled ?? false,
            createdById: userId,
          },
          select: feeSelect,
        });
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'platform_fee.created',
          entityType: 'platform_fee',
          entityId: fee.id,
          companyId,
          details: {
            type,
            value: formatDecimal(fee.value),
            enabled: fee.enabled,
          },
        });
        await auditReplaced(tx, replaced, fee.id, companyId, actor);
        return toResponse(fee);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          'Another fee of the same scope was enabled at the same time. Please try again.',
        );
      }
      throw error;
    }
  }

  async update(
    id: string,
    data: UpdatePlatformFeeDTO,
    actor: UserRef,
  ): Promise<PlatformFeeResponse> {
    const userId = userIdOf(actor);
    const existing = await this.prisma.platformFee.findUnique({
      where: { id },
      select: { id: true, type: true, value: true, companyId: true },
    });
    if (!existing) {
      throw new NotFoundException(`Platform fee with id = ${id} not found.`);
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
          ? await disableOthers(tx, existing.companyId, id, userId)
          : [];

        const fee = await tx.platformFee.update({
          where: { id },
          data: {
            type: data.type === undefined ? undefined : type,
            value: data.value === undefined ? undefined : value,
            description: data.description,
            enabled: data.enabled,
            updatedById: userId,
          },
          select: feeSelect,
        });
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'platform_fee.updated',
          entityType: 'platform_fee',
          entityId: id,
          companyId: existing.companyId,
          details: {
            type: fee.type,
            value: formatDecimal(fee.value),
            enabled: fee.enabled,
            ...(note ? { note } : {}),
          },
        });
        await auditReplaced(tx, replaced, id, existing.companyId, actor);
        return toResponse(fee);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          'Another fee of the same scope was enabled at the same time. Please try again.',
        );
      }
      throw error;
    }
  }
}
