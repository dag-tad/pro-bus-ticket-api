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
import { CancellationPolicyListQueryDto } from 'src/dto/cancellation-policy-list-query.dto';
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
import { companyFilter } from 'src/common/company-scope';

const likeEscaped = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Tiers furthest from departure first, as they are stored and applied. */
const TIER_ORDER = { hoursBeforeDeparture: 'desc' } as const;
const WITH_RELATIONS = {
  company: true,
  tiers: { orderBy: TIER_ORDER },
} as const;

/** The policies page's summary cards (user decisions 2026-12-27). */
export type CancellationPolicyStats = {
  total: number;
  active: number;
  inactive: number;
  /** Over the active policies' tiers: the highest refund (closest to departure on a tie). */
  highestRefund: {
    refundPercentage: string;
    hoursBeforeDeparture: string;
  } | null;
  /** Over the active policies' tiers: the tier closest to departure; inside it nothing is refunded. */
  minimumCutoff: {
    hoursBeforeDeparture: string;
    refundPercentage: string;
  } | null;
};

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
    options: CancellationPolicyListQueryDto,
    companyId?: string | null,
  ): Promise<PaginatedResponse<CancellationPolicyResponse>> {
    const { page = 1, limit = 10, sortBy, sortOrder } = options;
    const search = options.search?.trim();

    const filters: Prisma.CancellationPolicyWhereInput[] = [
      companyFilter(companyId ?? null),
    ];
    if (options.status) {
      filters.push({ enabled: options.status === 'active' });
    }
    if (search) {
      // the policy code the pages show: POL- and the first 4 characters of the id
      const codeMatches = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM cancellation_policies
        WHERE ('POL-' || left(id::text, 4)) ILIKE ${`%${likeEscaped(search)}%`}`;
      const contains = { contains: search, mode: 'insensitive' as const };
      filters.push({
        OR: [
          { description: contains },
          { tiers: { some: { timeWindowLabel: contains } } },
          ...(codeMatches.length
            ? [{ id: { in: codeMatches.map((r) => r.id) } }]
            : []),
        ],
      });
    }
    const where: Prisma.CancellationPolicyWhereInput = { AND: filters };

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.cancellationPolicy.findMany({
        where,
        include: WITH_RELATIONS,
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
      include: WITH_RELATIONS,
    });
    return row ? toPolicyResponse(row) : null;
  }

  /** The summary cards; `companyId` null is every company (the super admin). */
  async policyStats(
    companyId: string | null,
  ): Promise<CancellationPolicyStats> {
    const scope = companyFilter(companyId);
    const activeTiers = { cancellationPolicy: { ...scope, enabled: true } };
    const [total, active, highest, closest] = await this.prisma.$transaction([
      this.prisma.cancellationPolicy.count({ where: scope }),
      this.prisma.cancellationPolicy.count({
        where: { ...scope, enabled: true },
      }),
      this.prisma.cancellationPolicyTier.findFirst({
        where: activeTiers,
        orderBy: [
          { refundPercentage: 'desc' },
          { hoursBeforeDeparture: 'asc' },
        ],
      }),
      this.prisma.cancellationPolicyTier.findFirst({
        where: activeTiers,
        orderBy: [{ hoursBeforeDeparture: 'asc' }, { refundPercentage: 'asc' }],
      }),
    ]);
    const tierFigures = (tier: TierRow | null) =>
      tier
        ? {
            refundPercentage: formatDecimal(tier.refundPercentage),
            hoursBeforeDeparture: formatDecimal(tier.hoursBeforeDeparture),
          }
        : null;
    return {
      total,
      active,
      inactive: total - active,
      highestRefund: tierFigures(highest),
      minimumCutoff: tierFigures(closest),
    };
  }

  /**
   * User decisions 2026-12-27: one active policy per company, so activating a
   * policy deactivates the company's current one; deactivating the only active
   * policy is allowed (new bookings then get none, and the BR02 bands apply).
   * Bookings keep the policy they were made with. The same status is a 409.
   */
  async setPolicyStatus(data: {
    id: string;
    enabled: boolean;
    companyId: string | null;
    note?: string;
    actor?: ActorRef;
  }): Promise<CancellationPolicyResponse> {
    return await this.prisma.$transaction(async (tx) => {
      const found = await tx.cancellationPolicy.findFirst({
        where: { id: data.id, ...companyFilter(data.companyId) },
        select: { companyId: true },
      });
      if (!found) {
        throw new NotFoundException('Cancellation policy not found.');
      }
      await this.lockCompany(tx, found.companyId);
      // read again under the lock: a concurrent change may have switched it
      const current = await tx.cancellationPolicy.findUniqueOrThrow({
        where: { id: data.id },
        select: { enabled: true },
      });
      if (current.enabled === data.enabled) {
        throw new ConflictException(
          `The cancellation policy is already ${data.enabled ? 'active' : 'inactive'}.`,
        );
      }
      const actor = auditActor(data.actor);
      if (data.enabled) {
        const replaced = await tx.cancellationPolicy.findMany({
          where: { companyId: found.companyId, enabled: true },
          select: { id: true },
        });
        await tx.cancellationPolicy.updateMany({
          where: { id: { in: replaced.map((p) => p.id) } },
          data: { enabled: false },
        });
        for (const other of replaced) {
          await recordAudit(tx, {
            actor,
            action: 'cancellation_policy.status_changed',
            entityType: 'cancellation_policy',
            entityId: other.id,
            companyId: found.companyId,
            details: { from: true, to: false, replacedBy: data.id },
          });
        }
      }
      await tx.cancellationPolicy.update({
        where: { id: data.id },
        data: { enabled: data.enabled },
      });
      await recordAudit(tx, {
        actor,
        action: 'cancellation_policy.status_changed',
        entityType: 'cancellation_policy',
        entityId: data.id,
        companyId: found.companyId,
        details: {
          from: current.enabled,
          to: data.enabled,
          ...(data.note ? { note: data.note } : {}),
        },
      });
      const row = await tx.cancellationPolicy.findUniqueOrThrow({
        where: { id: data.id },
        include: WITH_RELATIONS,
      });
      return toPolicyResponse(row);
    });
  }

  /**
   * F52: the company's new policy. It applies to bookings made from now on; the previous
   * enabled policy is disabled (bookings already made keep theirs). With `enabled: false`
   * (user decision 2026-12-27) it is saved as an inactive draft and the active policy stays.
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
    const enabled = data.enabled !== false;

    return await this.prisma.$transaction(async (tx) => {
      await this.lockCompany(tx, companyId);
      if (enabled) {
        await tx.cancellationPolicy.updateMany({
          where: { companyId, enabled: true },
          data: { enabled: false },
        });
      }
      const policy = await this.createPolicy(
        tx,
        companyId,
        description || null,
        sorted,
        enabled,
      );
      await recordAudit(tx, {
        actor: auditActor(data.actor),
        action: 'cancellation_policy.created',
        entityType: 'cancellation_policy',
        entityId: policy.id,
        companyId,
        details: { tiers: sorted.length, enabled },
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
    enabled = true,
  ): Promise<CancellationPolicyResponse> {
    const policy = await tx.cancellationPolicy.create({
      data: { companyId, description, enabled },
    });
    await tx.cancellationPolicyTier.createMany({
      data: tiers.map((tier) => tierData(tier, policy.id)),
    });
    const allTiers = await tx.cancellationPolicyTier.findMany({
      where: { policy_tier_id: policy.id },
      orderBy: TIER_ORDER,
    });
    return { ...policy, tiers: allTiers.map(toTierResponse) };
  }
}
