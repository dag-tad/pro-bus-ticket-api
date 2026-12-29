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

/** A company's commission setting (F43): percent of each fare, or ETB per seat. */
export interface CommissionSetting {
  type: CommissionType;
  value: Prisma.Decimal;
}

/**
 * The company's commission on one seat (F43; decisions 2026-12-21): charged on
 * the seat fare only (the passenger service fee is the platform's), a
 * percentage rounded to 0.01 ETB half-up, a fixed amount never more than the
 * fare itself.
 */
export function seatCommission(
  fare: Prisma.Decimal,
  setting: CommissionSetting,
): Prisma.Decimal {
  const amount =
    setting.type === CommissionType.percentage
      ? money(fare.mul(setting.value).div(100))
      : money(setting.value);
  return Prisma.Decimal.min(amount, money(fare));
}

/** A gateway's processing fee (gateway_fees): percent of the amount paid, or ETB per payment. */
export interface GatewayFeeSetting {
  type: CommissionType;
  value: Prisma.Decimal;
}

/**
 * The payment gateway's processing fee, which the gateway adds on top of the
 * booking total when the customer pays it (Chapa's merchant setting in use).
 * Decisions 2026-12-28/29: shown at checkout from the gateway's enabled
 * gateway_fees row (Chapa seeded at 2.5 %, the rate seen on real payments);
 * no gateway quotes it before payment. A percentage is of the booking total,
 * rounded to 0.01 ETB half-up; a fixed fee is ETB per payment, not per seat.
 * Display only: the booking total, commission and payout do not include it,
 * and the fee Chapa actually took is in its verify answer (service_fee).
 */
export function gatewayCharge(
  total: Prisma.Decimal,
  setting: GatewayFeeSetting,
) {
  const fee =
    setting.type === CommissionType.percentage
      ? money(total.mul(setting.value).div(100))
      : money(setting.value);
  return { fee, charged: total.add(fee) };
}
