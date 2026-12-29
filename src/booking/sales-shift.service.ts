import {
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { recordAudit } from 'src/audit/audit-log';
import { ethiopianDayOf, ethiopianDayRange } from 'src/common/ethiopian-time';
import { Prisma } from 'src/generated/prisma/client';
import {
  PaymentMethod as DbPaymentMethod,
  PaymentStatus as DbPaymentStatus,
  RefundStatus,
} from 'src/generated/prisma/enums';
import { formatDecimal } from 'src/prisma/decimal';
import { PrismaService } from 'src/prisma/prisma.service';
import { ROLE } from 'src/enums/role.enum';
import { BOOKING_REFERENCE_ALPHABET } from './booking-reference';
import { gatewayOf } from './booking.service';
import type { SalesActor } from './sales.service';

/** Money the seller took: paid, including payments refunded since. */
const COLLECTED: DbPaymentStatus[] = [
  DbPaymentStatus.completed,
  DbPaymentStatus.refunded,
  DbPaymentStatus.partially_refunded,
];

export type OnlineGateway = 'chapa' | 'starpay' | 'online';

export const SHIFT_ALREADY_CLOSED =
  'You have already closed and handed over today. It can be submitted once a day.';

/** SHF- and 8 characters without look-alikes, like booking references. */
export function drawShiftReference(): string {
  let reference = 'SHF-';
  for (let i = 0; i < 8; i++) {
    reference +=
      BOOKING_REFERENCE_ALPHABET[randomInt(BOOKING_REFERENCE_ALPHABET.length)];
  }
  return reference;
}

const handoverSelect = {
  reference: true,
  shiftDate: true,
  openingFloat: true,
  cashSales: true,
  cashRefunds: true,
  expectedCash: true,
  countedCash: true,
  variance: true,
  note: true,
  closedAt: true,
} satisfies Prisma.SalesShiftHandoverSelect;

function toHandover(
  row: Prisma.SalesShiftHandoverGetPayload<{ select: typeof handoverSelect }>,
) {
  return {
    reference: row.reference,
    date: row.shiftDate.toISOString().slice(0, 10),
    openingFloat: formatDecimal(row.openingFloat),
    cashSales: formatDecimal(row.cashSales),
    cashRefunds: formatDecimal(row.cashRefunds),
    expectedCash: formatDecimal(row.expectedCash),
    countedCash: formatDecimal(row.countedCash),
    variance: formatDecimal(row.variance),
    note: row.note,
    closedAt: row.closedAt,
  };
}

const zero = () => new Prisma.Decimal(0);

/**
 * The sales person's shift summary and cash handover (decisions 2026-12-29):
 * the shift is today's Ethiopian calendar day; the seller enters the opening
 * float when closing; one handover per seller per day.
 *
 * - Sales: payments of bookings the seller made, completed today, refunded
 *   since or not (the money was taken), by cash and by online gateway.
 * - Cancellations: seats the seller cancelled today and the refunds due.
 * - Cash refunds paid: refunds the seller paid out at the counter today.
 * - Expected cash = opening float + cash sales - cash refunds paid.
 */
@Injectable()
export class SalesShiftService {
  constructor(private readonly prisma: PrismaService) {}

  private seller(actor: SalesActor) {
    if (!actor.userId || !actor.companyId) {
      throw new ForbiddenException('Your account is not linked to a company.');
    }
    return { userId: actor.userId, companyId: actor.companyId };
  }

  /** Today's totals, and today's handover once the seller has closed. */
  async summary(actor: SalesActor, now = new Date()) {
    const { userId, companyId } = this.seller(actor);
    const day = ethiopianDayOf(now);
    const totals = await this.totals(this.prisma, userId, companyId, day);
    const handover = await this.prisma.salesShiftHandover.findUnique({
      where: {
        sellerId_shiftDate: { sellerId: userId, shiftDate: dateOf(day) },
      },
      select: handoverSelect,
    });
    return {
      date: day,
      ...totals.view,
      handover: handover ? toHandover(handover) : null,
    };
  }

  /** Close today: the counted cash is compared with the expected cash and saved. */
  async close(
    actor: SalesActor,
    body: { openingFloat: string; countedCash: string; note?: string },
    now = new Date(),
  ) {
    const { userId, companyId } = this.seller(actor);
    const day = ethiopianDayOf(now);
    const openingFloat = new Prisma.Decimal(body.openingFloat);
    const countedCash = new Prisma.Decimal(body.countedCash);
    const note = body.note?.trim() ? body.note.trim() : null;

    try {
      const saved = await this.prisma.$transaction(async (tx) => {
        const { cashSales, cashRefunds } = await this.totals(
          tx,
          userId,
          companyId,
          day,
        );
        const expectedCash = openingFloat.plus(cashSales).minus(cashRefunds);
        const variance = countedCash.minus(expectedCash);
        const row = await tx.salesShiftHandover.create({
          data: {
            reference: drawShiftReference(),
            sellerId: userId,
            companyId,
            shiftDate: dateOf(day),
            openingFloat,
            cashSales,
            cashRefunds,
            expectedCash,
            countedCash,
            variance,
            note,
          },
          select: { id: true, ...handoverSelect },
        });
        await recordAudit(tx, {
          actor: { userId, role: ROLE.SALES },
          action: 'sales_shift.closed',
          entityType: 'sales_shift',
          entityId: row.id,
          companyId,
          details: {
            date: day,
            openingFloat: formatDecimal(openingFloat),
            cashSales: formatDecimal(cashSales),
            cashRefunds: formatDecimal(cashRefunds),
            expectedCash: formatDecimal(expectedCash),
            countedCash: formatDecimal(countedCash),
            variance: formatDecimal(variance),
            withNote: note !== null,
          },
        });
        return row;
      });
      return toHandover(saved);
    } catch (error) {
      // UQ_sales_shift_handovers_seller_day (and, very rarely, a reference
      // drawn twice: the seller can submit again).
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const already = await this.prisma.salesShiftHandover.count({
          where: { sellerId: userId, shiftDate: dateOf(day) },
        });
        throw new ConflictException(
          already > 0
            ? SHIFT_ALREADY_CLOSED
            : 'The handover could not be saved. Submit it again.',
        );
      }
      throw error;
    }
  }

  private async totals(
    db: Prisma.TransactionClient,
    userId: string,
    companyId: string,
    day: string,
  ) {
    const range = ethiopianDayRange(day);
    const [payments, cancelledRefunds, paidRefunds] = await Promise.all([
      db.payment.findMany({
        where: {
          status: { in: COLLECTED },
          paymentCompletedAt: range,
          booking: { createdById: userId, trip: { companyId } },
        },
        select: {
          amount: true,
          paymentMethod: true,
          paymentMetadata: true,
          booking: { select: { _count: { select: { passengers: true } } } },
        },
      }),
      // Refunds of the company's bookings created today; the ones this seller
      // cancelled carry their id (metadata.cancelledById, F31).
      db.refund.findMany({
        where: { createdAt: range, booking: { trip: { companyId } } },
        select: {
          refundAmount: true,
          metadata: true,
          _count: { select: { passengers: true } },
        },
      }),
      db.refund.findMany({
        where: {
          approvedBy: userId,
          status: RefundStatus.processed,
          processedAt: range,
          refundAmount: { gt: 0 },
          booking: { trip: { companyId } },
        },
        select: { refundAmount: true },
      }),
    ]);

    let tickets = 0;
    const cash = { bookings: 0, amount: zero() };
    const online = new Map<
      OnlineGateway,
      { bookings: number; amount: Prisma.Decimal }
    >();
    for (const p of payments) {
      tickets += p.booking?._count.passengers ?? 0;
      if (p.paymentMethod === DbPaymentMethod.cash) {
        cash.bookings += 1;
        cash.amount = cash.amount.plus(p.amount);
        continue;
      }
      const g = gatewayOf(p.paymentMetadata);
      const key: OnlineGateway =
        g === 'chapa' || g === 'starpay' ? g : 'online';
      const row = online.get(key) ?? { bookings: 0, amount: zero() };
      row.bookings += 1;
      row.amount = row.amount.plus(p.amount);
      online.set(key, row);
    }

    const mine = cancelledRefunds.filter(
      (r) =>
        (r.metadata as { cancelledById?: unknown } | null)?.cancelledById ===
        userId,
    );
    const cancellations = {
      seats: mine.reduce((n, r) => n + r._count.passengers, 0),
      refundTotal: mine.reduce((s, r) => s.plus(r.refundAmount), zero()),
    };
    const cashRefunds = paidRefunds.reduce(
      (s, r) => s.plus(r.refundAmount),
      zero(),
    );
    const onlineTotal = [...online.values()].reduce(
      (s, r) => s.plus(r.amount),
      zero(),
    );
    const gross = cash.amount.plus(onlineTotal);

    return {
      cashSales: cash.amount,
      cashRefunds,
      view: {
        tickets,
        bookings: payments.length,
        cancellations: {
          seats: cancellations.seats,
          refundTotal: formatDecimal(cancellations.refundTotal),
        },
        grossSales: formatDecimal(gross),
        // Gross less the refunds of today's cancellations by this seller.
        netRevenue: formatDecimal(gross.minus(cancellations.refundTotal)),
        cash: { bookings: cash.bookings, amount: formatDecimal(cash.amount) },
        online: (['chapa', 'starpay', 'online'] as const)
          .filter((g) => online.has(g))
          .map((g) => ({
            gateway: g,
            bookings: online.get(g)!.bookings,
            amount: formatDecimal(online.get(g)!.amount),
          })),
        cashRefunds: {
          count: paidRefunds.length,
          amount: formatDecimal(cashRefunds),
        },
        // Cash sales less the cash refunds paid: the drawer's change today.
        netCash: formatDecimal(cash.amount.minus(cashRefunds)),
      },
    };
  }
}

/** An Ethiopian calendar day (YYYY-MM-DD) as the DATE column value. */
function dateOf(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}
