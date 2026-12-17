import { BadRequestException } from '@nestjs/common';

export type SortDirection = 'asc' | 'desc';

/**
 * Resolves `sortBy` / `sortOrder` from PaginationDto against an allow-list.
 * TypeORM interpolated `sortBy` into the ORDER BY text: an unknown field failed with
 * a 500, and the value was not parameterized. Unknown fields are now a 400; an
 * empty value falls back to the default (as PaginationDto's default does).
 */
export function resolveSort<F extends string>(
  sortBy: string | undefined,
  sortOrder: string | undefined,
  allowed: readonly F[],
  fallback: F,
): Record<F, SortDirection> {
  const field = (sortBy || fallback) as F;
  if (!allowed.includes(field)) {
    throw new BadRequestException(
      `Invalid sortBy "${sortBy}". Allowed: ${allowed.join(', ')}`,
    );
  }
  const direction: SortDirection =
    String(sortOrder).toUpperCase() === 'ASC' ? 'asc' : 'desc';
  return { [field]: direction } as Record<F, SortDirection>;
}
