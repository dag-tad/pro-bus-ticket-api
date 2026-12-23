import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CancellationPolicyTierDTO,
  CreateCancellationPolicyDTO,
  MAX_POLICY_TIERS,
  MAX_TIER_HOURS,
} from 'src/dto/cancellation-policy-tier.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import {
  TransportCompanyResponse,
  toTransportCompanyResponse,
} from 'src/prisma/selects';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';
import { auditActor, type ActorRef, recordAudit } from 'src/audit/audit-log';

const POLICY_SORT_FIELDS = [
  'id',
  'companyId',
  'description',
  'enabled',
  'createdAt',
  'updatedAt',
] as const;

type TierRow = Prisma.CancellationPolicyTierGetPayload<object>;
type PolicyRow = Prisma.CancellationPolicyGetPayload<object>;
type PolicyWithRelationsRow = Prisma.CancellationPolicyGetPayload<{
  include: { company: true; tiers: true };
}>;

export type CancellationPolicyTierResponse = Omit<
  TierRow,
  'hoursBeforeDeparture' | 'refundPercentage'
> & { hoursBeforeDeparture: string; refundPercentage: string };

export type CancellationPolicyResponse = PolicyRow & {
  company?: TransportCompanyResponse;
  tiers: CancellationPolicyTierResponse[];
};

export function toTierResponse(tier: TierRow): CancellationPolicyTierResponse {
  return {
    ...tier,
    hoursBeforeDeparture: formatDecimal(tier.hoursBeforeDeparture),
    refundPercentage: formatDecimal(tier.refundPercentage),
  };
}

export function toPolicyResponse(
  policy: PolicyWithRelationsRow,
): CancellationPolicyResponse {
  return {
    ...policy,
    company: toTransportCompanyResponse(policy.company),
    tiers: policy.tiers.map(toTierResponse),
  };
}

/** At most 2 decimals, within 0..max: the DTO checks it, this is for other callers. */
function inRange(value: unknown, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= max &&
    Math.abs(value * 100 - Math.round(value * 100)) < 1e-6
  );
}

/**
 * F52 (user decisions): 1-10 tiers, refund 0-100 % and hours 0-999.99 with at
 * most 2 decimals, a label, no two tiers with the same hours, and a tier closer to
 * departure never refunds more than one further from it. Returns the tiers, furthest from
 * departure first.
 */
export function checkTiers(
  tiers: CancellationPolicyTierDTO[],
): CancellationPolicyTierDTO[] {
  if (
    !Array.isArray(tiers) ||
    tiers.length < 1 ||
    tiers.length > MAX_POLICY_TIERS
  ) {
    throw new BadRequestException(
      `A cancellation policy needs 1 to ${MAX_POLICY_TIERS} tiers.`,
    );
  }
  for (const tier of tiers) {
    if (
      !inRange(tier?.hoursBeforeDeparture, MAX_TIER_HOURS) ||
      !inRange(tier.refundPercentage, 100) ||
      typeof tier.timeWindowLabel !== 'string' ||
      tier.timeWindowLabel.trim() === ''
    ) {
      throw new BadRequestException(
        `Each tier needs hours before departure (0-${MAX_TIER_HOURS}), a refund percentage (0-100), both with at most 2 decimals, and a label.`,
      );
    }
  }
  const sorted = [...tiers].sort(
    (a, b) => b.hoursBeforeDeparture - a.hoursBeforeDeparture,
  );
  for (let i = 1; i < sorted.length; i++) {
    const further = sorted[i - 1];
    const closer = sorted[i];
    if (closer.hoursBeforeDeparture === further.hoursBeforeDeparture) {
      throw new BadRequestException(
        `Two tiers start at ${closer.hoursBeforeDeparture} hours before departure.`,
      );
    }
    if (closer.refundPercentage > further.refundPercentage) {
      throw new BadRequestException(
        `A tier closer to departure cannot refund more: ${closer.hoursBeforeDeparture} hours refunds ${closer.refundPercentage}% but ${further.hoursBeforeDeparture} hours refunds ${further.refundPercentage}%.`,
      );
    }
  }
  return sorted;
}

/**
 * Only the tier fields the DTO defines. The TypeORM version spread the request
 * object into save(), so an `id` in a tier would update (and move) an existing tier.
 */
function tierData(tier: CancellationPolicyTierDTO, policyId: string) {
  return {
    hoursBeforeDeparture: tier.hoursBeforeDeparture,
    refundPercentage: tier.refundPercentage,
    timeWindowLabel: tier.timeWindowLabel.trim(),
    policy_tier_id: policyId,
  };
}

@Injectable()
export class CancellationPolicyService {
  constructor(private readonly prisma: PrismaService) {}

  async findAllCancellationPolicies(
    options: PaginationDto,
    companyId?: string,
  ): Promise<PaginatedResponse<CancellationPolicyResponse>> {
    const { page = 1, limit = 10, sortBy, sortOrder } = options;

    const where: Prisma.CancellationPolicyWhereInput = companyId
      ? { companyId }
      : {};

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.cancellationPolicy.findMany({
        where,
        include: { company: true, tiers: true },
        orderBy: resolveSort(
          sortBy,
          sortOrder,
          POLICY_SORT_FIELDS,
          'createdAt',
        ),
        ...toSkipTake(page, limit),
      }),
      this.prisma.cancellationPolicy.count({ where }),
    ]);

    return buildPaginatedResponse(
      rows.map(toPolicyResponse),
      totalItems,
      page,
      limit,
    );
  }

  async getCancellationPolicyById(
    id: string,
    companyId?: string | null,
  ): Promise<CancellationPolicyResponse | null> {
    // TypeORM ignored an undefined or null companyId (no company filter);
    // Prisma would match `companyId IS NULL` for null, so both become undefined.
    const row = await this.prisma.cancellationPolicy.findFirst({
      where: { id, companyId: companyId ?? undefined },
      include: { company: true, tiers: true },
    });
    return row ? toPolicyResponse(row) : null;
  }

  /**
   * F52: the company's new policy. It applies to bookings made from now on; the previous
   * enabled policy is disabled (bookings already made keep theirs).
   */
  async createCancellationPolicy(
    data: CreateCancellationPolicyDTO & {
      companyId?: string | null;
      actor?: ActorRef;
    },
  ): Promise<CancellationPolicyResponse> {
    const { companyId, description, tiers } = data;
    if (!companyId) {
      throw new BadRequestException('companyId is required.');
    }
    const sorted = checkTiers(tiers);

    return await this.prisma.$transaction(async (tx) => {
      await this.lockCompany(tx, companyId);
      await tx.cancellationPolicy.updateMany({
        where: { companyId, enabled: true },
        data: { enabled: false },
      });
      const policy = await this.createPolicy(
        tx,
        companyId,
        description || null,
        sorted,
      );
      await recordAudit(tx, {
        actor: auditActor(data.actor),
        action: 'cancellation_policy.created',
        entityType: 'cancellation_policy',
        entityId: policy.id,
        companyId,
        details: { tiers: sorted.length },
      });
      return policy;
    });
  }

  /**
   * F52 (user decision): a new version of the company's enabled policy, which replaces it.
   * The description is kept unless a new one is sent. `companyId` is the caller's company
   * scope (a company admin), or undefined (the super admin).
   */
  async updateCancellationPolicy(data: {
    id: string;
    companyId?: string | null;
    description?: string;
    tiers: CancellationPolicyTierDTO[];
    actor?: ActorRef;
  }): Promise<CancellationPolicyResponse> {
    const sorted = checkTiers(data.tiers);

    return await this.prisma.$transaction(async (tx) => {
      const found = await tx.cancellationPolicy.findFirst({
        where: { id: data.id, companyId: data.companyId ?? undefined },
        select: { companyId: true },
      });
      if (!found) {
        throw new NotFoundException('Cancellation policy not found.');
      }
      await this.lockCompany(tx, found.companyId);
      // read again under the lock: a concurrent edit may have replaced it
      const current = await tx.cancellationPolicy.findUniqueOrThrow({
        where: { id: data.id },
        select: { enabled: true, description: true },
      });
      if (!current.enabled) {
        throw new ConflictException(
          "Only the company's current cancellation policy can be edited; this one has been replaced.",
        );
      }
      await tx.cancellationPolicy.update({
        where: { id: data.id },
        data: { enabled: false },
      });
      const description =
        data.description === undefined
          ? current.description
          : data.description || null;
      const policy = await this.createPolicy(
        tx,
        found.companyId,
        description,
        sorted,
      );
      await recordAudit(tx, {
        actor: auditActor(data.actor),
        action: 'cancellation_policy.updated',
        entityType: 'cancellation_policy',
        entityId: policy.id,
        companyId: found.companyId,
        details: { replaces: data.id, tiers: sorted.length },
      });
      return policy;
    });
  }

  /** Serialises policy saves of one company (FK checks on the company are not blocked). */
  private async lockCompany(tx: Prisma.TransactionClient, companyId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM transport_companies WHERE id = ${companyId}::uuid FOR NO KEY UPDATE`;
    if (rows.length === 0) {
      throw new NotFoundException('Company not found.');
    }
  }

  private async createPolicy(
    tx: Prisma.TransactionClient,
    companyId: string,
    description: string | null,
    tiers: CancellationPolicyTierDTO[],
  ): Promise<CancellationPolicyResponse> {
    const policy = await tx.cancellationPolicy.create({
      data: { companyId, description, enabled: true },
    });
    await tx.cancellationPolicyTier.createMany({
      data: tiers.map((tier) => tierData(tier, policy.id)),
    });
    const allTiers = await tx.cancellationPolicyTier.findMany({
      where: { policy_tier_id: policy.id },
      orderBy: { hoursBeforeDeparture: 'desc' },
    });
    return { ...policy, tiers: allTiers.map(toTierResponse) };
  }
}
