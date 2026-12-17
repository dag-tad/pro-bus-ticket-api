import { BadGatewayException, Injectable } from '@nestjs/common';
import {
  CancellationPolicyTierDTO,
  CreateCancellationPolicyDTO,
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

/**
 * Only the tier fields the DTO defines. The TypeORM version spread the request
 * object into save(), so an `id` in a tier would update (and move) an existing tier.
 */
function tierData(tier: CancellationPolicyTierDTO, policyId: string) {
  return {
    hoursBeforeDeparture: tier.hoursBeforeDeparture,
    refundPercentage: tier.refundPercentage,
    timeWindowLabel: tier.timeWindowLabel,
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

  async createCancellationPolicy(
    data: CreateCancellationPolicyDTO & { companyId: string },
  ) {
    try {
      const { companyId, description, tiers } = data;
      return await this.replaceCompanyPolicy(companyId, description, tiers);
    } catch (error) {
      console.log(JSON.stringify(error, null, 2));
      throw new BadGatewayException('Internal server error. Please try again.');
    }
  }

  async updateCancellationPolicy(data: {
    tiers: CancellationPolicyTierDTO[];
    companyId: string;
    id: string;
  }) {
    try {
      // As before: "update" creates a new enabled policy for the company and
      // disables the others; `id` is not used.
      const { companyId, tiers } = data;
      return await this.replaceCompanyPolicy(companyId, undefined, tiers);
    } catch {
      throw new BadGatewayException('Internal server error. Please try again.');
    }
  }

  /** Disables the company's policies and creates a new enabled one, atomically. */
  private async replaceCompanyPolicy(
    companyId: string,
    description: string | undefined,
    tiers: CancellationPolicyTierDTO[],
  ): Promise<CancellationPolicyResponse> {
    if (!companyId) {
      // TypeORM failed on the NOT NULL column; without this guard the
      // updateMany below would disable every company's policies before failing.
      throw new Error('companyId is required');
    }

    return await this.prisma.$transaction(async (tx) => {
      await tx.cancellationPolicy.updateMany({
        where: { companyId },
        data: { enabled: false },
      });

      const policy = await tx.cancellationPolicy.create({
        data: { companyId, description, enabled: true },
      });

      for (const tier of tiers) {
        await tx.cancellationPolicyTier.create({
          data: tierData(tier, policy.id),
        });
      }

      const allTiers = await tx.cancellationPolicyTier.findMany({
        where: { policy_tier_id: policy.id },
      });

      return { ...policy, tiers: allTiers.map(toTierResponse) };
    });
  }
}
