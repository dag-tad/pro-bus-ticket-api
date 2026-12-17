import { PaginatedResponse } from '../interfaces/paginatedResponse.interface';

/**
 * Shared pagination for Prisma queries. Produces exactly the `meta` object the
 * services build by hand today, so responses stay unchanged when a module moves
 * from TypeORM to Prisma (PRISMA_MIGRATION_PLAN.md step 3).
 */

/** `page` is 1-based. Use the result as `findMany({ skip, take })`. */
export function toSkipTake(
  page: number,
  limit: number,
): { skip: number; take: number } {
  return { skip: (page - 1) * limit, take: limit };
}

export function buildPaginatedResponse<T>(
  data: T[],
  totalItems: number,
  page: number,
  limit: number,
): PaginatedResponse<T> {
  const totalPages = Math.ceil(totalItems / limit);
  return {
    data,
    meta: {
      limit,
      totalItems,
      totalPages,
      hasNextPage: page < totalPages,
      hasPreviousPage: page > 1,
      page,
    },
  };
}
