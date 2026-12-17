import { Prisma } from 'src/generated/prisma/client';
import { CommissionType } from 'src/generated/prisma/enums';

/**
 * Booking amounts (audit F05; decisions 2026-12-17):
 * - each seat is charged the trip's `baseFare` (not `currentFare`);
 * - the passenger service fee comes from the enabled `platform_fees` row
 *   (company-specific first, else global; none means no fee): a percentage of
 *   the seat fare or a fixed ETB amount per seat;
 * - the fee is rounded per seat to 0.01 ETB, half-up, and every total is the
 *   exact sum of the per-seat amounts, so the booking, its passenger rows and
 *   the StarPay order always agree.
 * All arithmetic uses decimals, never JavaScript floating point.
 */

export interface ServiceFee {
  type: CommissionType;
  value: Prisma.Decimal;
}

export interface SeatAmounts {
  fare: Prisma.Decimal;
  platformFee: Prisma.Decimal;
  total: Prisma.Decimal;
}

const MONEY_SCALE = 2;

function money(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(MONEY_SCALE, Prisma.Decimal.ROUND_HALF_UP);
}

/** Amounts for one seat. */
export function seatAmounts(
  baseFare: Prisma.Decimal,
  fee: ServiceFee | null,
): SeatAmounts {
  const fare = money(baseFare);
  let platformFee = new Prisma.Decimal(0);

  if (fee) {
    platformFee =
      fee.type === CommissionType.percentage
        ? money(fare.mul(fee.value).div(100))
        : money(fee.value);
  }

  return { fare, platformFee, total: fare.add(platformFee) };
}

/** Amounts for a booking of `seats` seats at the same per-seat amounts. */
export function bookingAmounts(seat: SeatAmounts, seats: number): SeatAmounts {
  return {
    fare: seat.fare.mul(seats),
    platformFee: seat.platformFee.mul(seats),
    total: seat.total.mul(seats),
  };
}
