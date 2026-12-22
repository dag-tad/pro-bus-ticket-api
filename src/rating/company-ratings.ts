import { Prisma } from 'src/generated/prisma/client';

export interface CompanyRatingSummary {
  /** Rounded to 2 decimals; null without reviews. */
  average: number | null;
  count: number;
}

/**
 * F45/F48 (RR04): each company's average rating and review count, shown
 * reviews only (a review the super admin hid is not counted).
 */
export async function companyRatings(
  db: Prisma.TransactionClient,
  companyIds: string[],
): Promise<Map<string, CompanyRatingSummary>> {
  if (companyIds.length === 0) return new Map();
  const rows = await db.companyRating.groupBy({
    by: ['companyId'],
    where: { companyId: { in: companyIds }, hiddenAt: null },
    _avg: { rating: true },
    _count: { _all: true },
  });
  return new Map(
    rows.map((r) => [
      r.companyId,
      {
        average:
          r._avg.rating === null ? null : Math.round(r._avg.rating * 100) / 100,
        count: r._count._all,
      },
    ]),
  );
}
