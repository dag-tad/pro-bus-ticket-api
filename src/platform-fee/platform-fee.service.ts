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
        if (data.enabled) {
          await tx.platformFee.updateMany({
            where: { companyId, enabled: true },
            data: { enabled: false, updatedById: userId },
          });
        }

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

    try {
      return await this.prisma.$transaction(async (tx) => {
        if (data.enabled) {
          await tx.platformFee.updateMany({
            where: {
              companyId: existing.companyId,
              enabled: true,
              id: { not: id },
            },
            data: { enabled: false, updatedById: userId },
          });
        }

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
          },
        });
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
