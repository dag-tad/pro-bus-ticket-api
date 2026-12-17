import { Prisma } from '../generated/prisma/client';

/**
 * Decimal columns leave the API as strings with the column's scale, exactly as
 * TypeORM/pg returned them ("5.00", "0.50"). Prisma's Decimal would serialize
 * without trailing zeros ("5"), so every decimal is formatted here
 * (PRISMA_MIGRATION_PLAN.md section 0: money stays "5.00").
 */
export function formatDecimal(value: Prisma.Decimal, scale?: number): string;
export function formatDecimal(
  value: Prisma.Decimal | null,
  scale?: number,
): string | null;
export function formatDecimal(
  value: Prisma.Decimal | null,
  scale = 2,
): string | null {
  return value === null ? null : value.toFixed(scale);
}
