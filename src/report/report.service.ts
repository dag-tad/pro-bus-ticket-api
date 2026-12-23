import { BadRequestException, Injectable } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import {
  ethiopianDayFrom,
  ethiopianDayOf,
  ethiopianDayRange,
  PLATFORM_TIME_ZONE,
} from 'src/common/ethiopian-time';
import { phoneSpellings } from 'src/common/ethiopian-phone';
import { maskTicketNumber } from 'src/booking/boarding.service';
import {
  CompanyBookingsQueryDto,
  ReportPeriod,
  ReportSummaryQueryDto,
  RevenueReportQueryDto,
  TransactionsQueryDto,
} from 'src/dto/report.dto';

/**
 * F47 (SRD TC03, TC04, TC07, AD03, AD04, AD05; decisions 2026-12-22).
 *
 * Revenue (TC07, AD04):
 * - A booking counts on the Ethiopian day it was paid (`paymentTime`),
 *   whatever happened to it later; bookings never paid do not count.
 * - fare: the seat fares of its seats (without the service fee).
 * - refunds: the fare part of refunds recorded on that day (not rejected or
 *   failed), so a later cancellation lowers the day it happened.
 * - netFare = fare - refunds. commission (F43, kept on refunds) is the
 *   platform's; companyShare = netFare - commission.
 * - serviceFee: charged minus refunded; platformShare = serviceFee + commission.
 * - Weeks start on Monday, months are calendar months, days are Ethiopian
 *   days (F36). Money is "0.00" strings.
 * Payouts are out of scope (user decision, F46 skipped).
 */

const DAY_RANGE_MAX = 366;
const LONG_RANGE_MAX = 1096;
const TOP = 10;
const ZERO = new Prisma.Decimal(0);

/** For the SQL: the zone as a literal (a fixed, known name). */
const ZONE = Prisma.raw(`'${PLATFORM_TIME_ZONE}'`);

function addDays(day: string, n: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return (
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
      86_400_000 +
    1
  );
}

/** The bucket a day is in: the day, its week's Monday, or its month. */
function bucketOf(day: string, period: ReportPeriod): string {
  if (period === 'month') return day.slice(0, 7);
  if (period === 'week') {
    const weekday = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
    return addDays(day, -weekday);
  }
  return day;
}

/** Every bucket of the range with the days of it inside the range. */
function bucketsOf(from: string, to: string, period: ReportPeriod) {
  const list: { period: string; from: string; to: string }[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const key = bucketOf(day, period);
    const last = list[list.length - 1];
    if (last?.period === key) last.to = day;
    else list.push({ period: key, from: day, to: day });
  }
  return list;
}

/** The SQL text of a timestamp's bucket, as `bucketOf` names it. */
function bucketSql(column: Prisma.Sql, period: ReportPeriod): Prisma.Sql {
  if (period === 'month') {
    return Prisma.sql`to_char(${column} AT TIME ZONE ${ZONE}, 'YYYY-MM')`;
  }
  if (period === 'week') {
    return Prisma.sql`to_char(date_trunc('week', ${column} AT TIME ZONE ${ZONE}), 'YYYY-MM-DD')`;
  }
  return Prisma.sql`to_char(${column} AT TIME ZONE ${ZONE}, 'YYYY-MM-DD')`;
}

function companySql(companyId: string | null): Prisma.Sql {
  return companyId
    ? Prisma.sql`AND t."companyId" = ${companyId}::uuid`
    : Prisma.empty;
}

const money = (value: string | number | Prisma.Decimal | null | undefined) =>
  new Prisma.Decimal(value ?? 0);

/** Range checks shared by the reports: real days, in order, not too long. */
function resolveRange(
  query: { from?: string; to?: string },
  maxDays: number | null,
): { from: string; to: string; start: Date; end: Date } {
  const to = query.to ? ethiopianDayFrom(query.to) : ethiopianDayOf(new Date());
  const from = query.from
    ? ethiopianDayFrom(query.from)
    : to && addDays(to, -29);
  if (!from || !to) {
    throw new BadRequestException('from and to must be real dates.');
  }
  if (from > to) throw new BadRequestException('from must not be after to.');
  if (maxDays !== null && daysBetween(from, to) > maxDays) {
    throw new BadRequestException(
      `The report covers at most ${maxDays} days; choose a shorter range or a longer period.`,
    );
  }
  const { gte: start, lte: end } = ethiopianDayRange(from, to);
  return { from, to, start, end };
}

/** An optional day filter of a list (no length limit). */
export function optionalRange(query: { from?: string; to?: string }) {
  if (!query.from && !query.to) return undefined;
  const from = query.from ? ethiopianDayFrom(query.from) : null;
  const to = query.to ? ethiopianDayFrom(query.to) : null;
  if ((query.from && !from) || (query.to && !to)) {
    throw new BadRequestException('from and to must be real dates.');
  }
  if (from && to && from > to) {
    throw new BadRequestException('from must not be after to.');
  }
  return {
    ...(from ? { gte: ethiopianDayRange(from).gte } : {}),
    ...(to ? { lte: ethiopianDayRange(to).lte } : {}),
  };
}

type SeatRow = {
  bucket: string;
  bookings: number;
  tickets: number;
  fare: string;
  fee: string;
  cash_tickets: number;
  cash_fare: string;
};
type CommissionRow = { bucket: string; commission: string };
type RefundRow = {
  bucket: string;
  refunds: number;
  fare_refunded: string;
  fee_refunded: string;
};

interface Figures {
  bookings: number;
  tickets: number;
  fare: Prisma.Decimal;
  refunds: number;
  fareRefunded: Prisma.Decimal;
  fee: Prisma.Decimal;
  feeRefunded: Prisma.Decimal;
  commission: Prisma.Decimal;
  cashTickets: number;
  cashFare: Prisma.Decimal;
}

const emptyFigures = (): Figures => ({
  bookings: 0,
  tickets: 0,
  fare: ZERO,
  refunds: 0,
  fareRefunded: ZERO,
  fee: ZERO,
  feeRefunded: ZERO,
  commission: ZERO,
  cashTickets: 0,
  cashFare: ZERO,
});

function addFigures(a: Figures, b: Figures): Figures {
  return {
    bookings: a.bookings + b.bookings,
    tickets: a.tickets + b.tickets,
    fare: a.fare.plus(b.fare),
    refunds: a.refunds + b.refunds,
    fareRefunded: a.fareRefunded.plus(b.fareRefunded),
    fee: a.fee.plus(b.fee),
    feeRefunded: a.feeRefunded.plus(b.feeRefunded),
    commission: a.commission.plus(b.commission),
    cashTickets: a.cashTickets + b.cashTickets,
    cashFare: a.cashFare.plus(b.cashFare),
  };
}

/** The figures as the API returns them. */
function present(f: Figures, platform: boolean) {
  const netFare = f.fare.minus(f.fareRefunded);
  const serviceFee = f.fee.minus(f.feeRefunded);
  return {
    bookings: f.bookings,
    tickets: f.tickets,
    fare: formatDecimal(f.fare),
    refunds: f.refunds,
    refundedFare: formatDecimal(f.fareRefunded),
    netFare: formatDecimal(netFare),
    commission: formatDecimal(f.commission),
    companyShare: formatDecimal(netFare.minus(f.commission)),
    byPayment: {
      cash: { tickets: f.cashTickets, fare: formatDecimal(f.cashFare) },
      online: {
        tickets: f.tickets - f.cashTickets,
        fare: formatDecimal(f.fare.minus(f.cashFare)),
      },
    },
    ...(platform
      ? {
          serviceFee: formatDecimal(serviceFee),
          platformShare: formatDecimal(serviceFee.plus(f.commission)),
        }
      : {}),
  };
}

@Injectable()
export class ReportService {
  constructor(private readonly prisma: PrismaService) {}

  // ------------------------------------------------------------ revenue

  /** TC07 (company) and AD04 (platform, companyId null = all). */
  async revenue(
    companyId: string | null,
    query: RevenueReportQueryDto,
    platform: boolean,
  ) {
    const period = query.period ?? 'day';
    const range = resolveRange(
      query,
      period === 'day' ? DAY_RANGE_MAX : LONG_RANGE_MAX,
    );
    const rows = await this.figuresBy(companyId, range, period);
    const series = bucketsOf(range.from, range.to, period).map((b) => ({
      ...b,
      ...present(rows.get(b.period) ?? emptyFigures(), platform),
    }));
    const total = [...rows.values()].reduce(addFigures, emptyFigures());
    return {
      from: range.from,
      to: range.to,
      period,
      companyId,
      totals: present(total, platform),
      series,
    };
  }

  private async figuresBy(
    companyId: string | null,
    range: { start: Date; end: Date },
    period: ReportPeriod,
  ): Promise<Map<string, Figures>> {
    const paid = bucketSql(Prisma.sql`b."paymentTime"`, period);
    const refunded = bucketSql(Prisma.sql`r."createdAt"`, period);
    const company = companySql(companyId);
    const [seats, commissions, refunds] = await Promise.all([
      this.prisma.$queryRaw<SeatRow[]>`
        SELECT ${paid} AS bucket,
               count(DISTINCT b.id)::int AS bookings,
               count(bp.id)::int AS tickets,
               coalesce(sum(bp."totalAmount" - bp."platformFee"), 0)::text AS fare,
               coalesce(sum(bp."platformFee"), 0)::text AS fee,
               (count(bp.id) FILTER (WHERE cash.id IS NOT NULL))::int AS cash_tickets,
               coalesce(sum(bp."totalAmount" - bp."platformFee") FILTER (WHERE cash.id IS NOT NULL), 0)::text AS cash_fare
        FROM bookings b
        JOIN trips t ON t.id = b."tripId"
        JOIN booking_passengers bp ON bp."bookingId" = b.id
        LEFT JOIN LATERAL (
          SELECT p.id FROM payments p
          WHERE p."bookingId" = b.id AND p."paymentMethod" = 'cash' LIMIT 1) cash ON true
        WHERE b."paymentTime" BETWEEN ${range.start} AND ${range.end} ${company}
        GROUP BY 1`,
      this.prisma.$queryRaw<CommissionRow[]>`
        SELECT ${paid} AS bucket, coalesce(sum(b."commissionAmount"), 0)::text AS commission
        FROM bookings b
        JOIN trips t ON t.id = b."tripId"
        WHERE b."paymentTime" BETWEEN ${range.start} AND ${range.end} ${company}
        GROUP BY 1`,
      this.prisma.$queryRaw<RefundRow[]>`
        SELECT ${refunded} AS bucket,
               count(r.id)::int AS refunds,
               coalesce(sum(r."refundAmount" - r."platformFeeRefunded"), 0)::text AS fare_refunded,
               coalesce(sum(r."platformFeeRefunded"), 0)::text AS fee_refunded
        FROM refunds r
        JOIN bookings b ON b.id = r."bookingId"
        JOIN trips t ON t.id = b."tripId"
        WHERE r."createdAt" BETWEEN ${range.start} AND ${range.end}
          AND r.status NOT IN ('rejected', 'failed') ${company}
        GROUP BY 1`,
    ]);

    const byBucket = new Map<string, Figures>();
    const at = (bucket: string) => {
      let figures = byBucket.get(bucket);
      if (!figures) {
        figures = emptyFigures();
        byBucket.set(bucket, figures);
      }
      return figures;
    };
    for (const row of seats) {
      Object.assign(at(row.bucket), {
        bookings: row.bookings,
        tickets: row.tickets,
        fare: money(row.fare),
        fee: money(row.fee),
        cashTickets: row.cash_tickets,
        cashFare: money(row.cash_fare),
      });
    }
    for (const row of commissions) {
      at(row.bucket).commission = money(row.commission);
    }
    for (const row of refunds) {
      Object.assign(at(row.bucket), {
        refunds: row.refunds,
        fareRefunded: money(row.fare_refunded),
        feeRefunded: money(row.fee_refunded),
      });
    }
    return byBucket;
  }

  // ------------------------------------------------------------ summary

  /**
   * TC04 (self vs proxy), AD04 (popular routes, companies), AD05 (proxy
   * booking analytics), for bookings paid in the range.
   */
  async summary(
    companyId: string | null,
    query: ReportSummaryQueryDto,
    platform: boolean,
  ) {
    const range = resolveRange(query, LONG_RANGE_MAX);
    const company = companySql(companyId);
    const window = Prisma.sql`b."paymentTime" BETWEEN ${range.start} AND ${range.end} ${company}`;

    type TypeRow = {
      type: string;
      channel: string;
      bookings: number;
      tickets: number;
      fare: string;
      bookers: number;
    };
    type RouteRow = {
      origin: string;
      destination: string;
      bookings: number;
      tickets: number;
      fare: string;
    };
    type CompanyRow = {
      id: string;
      name: string;
      bookings: number;
      tickets: number;
      fare: string;
    };
    type StatusRow = { status: string; count: number };

    const [types, routes, companies, statuses, totals] = await Promise.all([
      this.prisma.$queryRaw<TypeRow[]>`
        SELECT b."bookingType"::text AS type,
               CASE WHEN b."createdById" IS NULL THEN 'online' ELSE 'counter' END AS channel,
               count(DISTINCT b.id)::int AS bookings,
               count(bp.id)::int AS tickets,
               coalesce(sum(bp."totalAmount" - bp."platformFee"), 0)::text AS fare,
               count(DISTINCT b."bookerId")::int AS bookers
        FROM bookings b
        JOIN trips t ON t.id = b."tripId"
        JOIN booking_passengers bp ON bp."bookingId" = b.id
        WHERE ${window}
        GROUP BY 1, 2`,
      this.prisma.$queryRaw<RouteRow[]>`
        SELECT oc."cityName" AS origin, dc."cityName" AS destination,
               count(DISTINCT b.id)::int AS bookings,
               count(bp.id)::int AS tickets,
               coalesce(sum(bp."totalAmount" - bp."platformFee"), 0)::text AS fare
        FROM bookings b
        JOIN trips t ON t.id = b."tripId"
        JOIN cities oc ON oc.id = t."originCityId"
        JOIN cities dc ON dc.id = t."destinationCityId"
        JOIN booking_passengers bp ON bp."bookingId" = b.id
        WHERE ${window}
        GROUP BY oc."cityName", dc."cityName"
        ORDER BY tickets DESC, fare DESC, origin, destination
        LIMIT ${TOP}`,
      platform
        ? this.prisma.$queryRaw<CompanyRow[]>`
            SELECT c.id::text AS id, c.name,
                   count(DISTINCT b.id)::int AS bookings,
                   count(bp.id)::int AS tickets,
                   coalesce(sum(bp."totalAmount" - bp."platformFee"), 0)::text AS fare
            FROM bookings b
            JOIN trips t ON t.id = b."tripId"
            JOIN transport_companies c ON c.id = t."companyId"
            JOIN booking_passengers bp ON bp."bookingId" = b.id
            WHERE ${window}
            GROUP BY c.id, c.name
            ORDER BY sum(bp."totalAmount" - bp."platformFee") DESC, c.name
            LIMIT ${TOP}`
        : Promise.resolve([] as CompanyRow[]),
      this.prisma.$queryRaw<StatusRow[]>`
        SELECT b.status::text AS status, count(*)::int AS count
        FROM bookings b
        JOIN trips t ON t.id = b."tripId"
        WHERE b."createdAt" BETWEEN ${range.start} AND ${range.end} ${company}
        GROUP BY 1
        ORDER BY 1`,
      this.figuresBy(companyId, range, 'month'),
    ]);

    const breakdown = (rows: TypeRow[]) => {
      const bookings = rows.reduce((n, r) => n + r.bookings, 0);
      const tickets = rows.reduce((n, r) => n + r.tickets, 0);
      const fare = rows.reduce((d, r) => d.plus(r.fare), ZERO);
      return { bookings, tickets, fare: formatDecimal(fare) };
    };
    const self = types.filter((r) => r.type === 'self');
    const proxy = types.filter((r) => r.type === 'proxy');
    const proxyOnline = proxy.filter((r) => r.channel === 'online');
    const proxyCounts = breakdown(proxy);
    const allBookings = types.reduce((n, r) => n + r.bookings, 0);

    return {
      from: range.from,
      to: range.to,
      companyId,
      totals: present(
        [...totals.values()].reduce(addFigures, emptyFigures()),
        platform,
      ),
      byBookingType: { self: breakdown(self), proxy: proxyCounts },
      byChannel: {
        online: breakdown(types.filter((r) => r.channel === 'online')),
        counter: breakdown(types.filter((r) => r.channel === 'counter')),
      },
      // AD05: proxy bookings made by signed-in bookers online
      proxy: {
        share:
          allBookings === 0
            ? '0.00'
            : formatDecimal(
                new Prisma.Decimal(proxyCounts.bookings)
                  .times(100)
                  .dividedBy(allBookings),
              ),
        bookers: proxyOnline.reduce((n, r) => n + r.bookers, 0),
        passengersPerBooking:
          proxyCounts.bookings === 0
            ? '0.00'
            : formatDecimal(
                new Prisma.Decimal(proxyCounts.tickets).dividedBy(
                  proxyCounts.bookings,
                ),
              ),
      },
      popularRoutes: routes.map((r) => ({
        ...r,
        fare: formatDecimal(money(r.fare)),
      })),
      ...(platform
        ? {
            topCompanies: companies.map((c) => ({
              ...c,
              fare: formatDecimal(money(c.fare)),
            })),
          }
        : {}),
      // every booking made in the range, paid or not
      bookingsByStatus: Object.fromEntries(
        statuses.map((s) => [s.status, s.count]),
      ),
    };
  }

  // ------------------------------------------------------------ bookings

  /** TC03: the bookings on the company's trips, newest first. */
  async companyBookings(companyId: string, query: CompanyBookingsQueryDto) {
    const created = optionalRange(query);
    const search = query.search?.trim();
    const where: Prisma.BookingWhereInput = {
      trip: { companyId },
      ...(created ? { createdAt: created } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.bookingType ? { bookingType: query.bookingType } : {}),
      ...(query.tripId ? { tripId: query.tripId } : {}),
      ...(search
        ? {
            OR: [
              { bookingReference: { contains: search, mode: 'insensitive' } },
              { contactName: { contains: search, mode: 'insensitive' } },
              { contactPhone: { in: phoneSpellings(search) } },
            ],
          }
        : {}),
    };
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const [rows, total] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(page, limit),
        select: {
          id: true,
          bookingReference: true,
          status: true,
          bookingType: true,
          contactName: true,
          contactPhone: true,
          fare: true,
          platformFee: true,
          totalAmount: true,
          commissionAmount: true,
          refundAmount: true,
          paymentTime: true,
          cancellationTime: true,
          createdAt: true,
          createdBy: { select: { firstName: true, lastName: true } },
          trip: {
            select: {
              id: true,
              departureTime: true,
              originCity: { select: { cityName: true } },
              destinationCity: { select: { cityName: true } },
            },
          },
          payments: {
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { paymentMethod: true, status: true },
          },
          passengers: {
            orderBy: { seatNumber: 'asc' },
            select: {
              seatNumber: true,
              ticketNumber: true,
              isBoarded: true,
              cancelledAt: true,
              passenger: { select: { fullName: true } },
            },
          },
        },
      }),
      this.prisma.booking.count({ where }),
    ]);
    const data = rows.map((b) => ({
      id: b.id,
      bookingReference: b.bookingReference,
      status: b.status,
      bookingType: b.bookingType,
      channel: b.createdBy ? 'counter' : 'online',
      soldBy: b.createdBy
        ? `${b.createdBy.firstName} ${b.createdBy.lastName}`.trim()
        : null,
      contactName: b.contactName,
      contactPhone: b.contactPhone,
      createdAt: b.createdAt,
      paidAt: b.paymentTime,
      cancelledAt: b.cancellationTime,
      trip: {
        id: b.trip.id,
        origin: b.trip.originCity.cityName,
        destination: b.trip.destinationCity.cityName,
        departureTime: b.trip.departureTime,
      },
      payment: b.payments[0]
        ? { method: b.payments[0].paymentMethod, status: b.payments[0].status }
        : null,
      amounts: {
        fare: formatDecimal(b.fare),
        serviceFee: formatDecimal(b.platformFee),
        total: formatDecimal(b.totalAmount),
        commission: formatDecimal(b.commissionAmount),
        refund: formatDecimal(b.refundAmount),
      },
      passengers: b.passengers.map((p) => ({
        name: p.passenger.fullName,
        seat: p.seatNumber,
        ticketNumber: maskTicketNumber(p.ticketNumber),
        boarded: p.isBoarded,
        cancelled: p.cancelledAt !== null,
      })),
    }));
    return buildPaginatedResponse(data, total, page, limit);
  }

  // ------------------------------------------------------------ transactions

  /** AD03: every payment, newest first, with its booking and refunds. */
  async transactions(query: TransactionsQueryDto) {
    if (query.companyId && !isUUID(query.companyId)) {
      throw new BadRequestException('companyId must be a UUID.');
    }
    const started = optionalRange(query);
    const search = query.search?.trim();
    const where: Prisma.PaymentWhereInput = {
      ...(query.companyId
        ? { booking: { trip: { companyId: query.companyId } } }
        : {}),
      ...(started ? { createdAt: started } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.method ? { paymentMethod: query.method } : {}),
      ...(search
        ? {
            OR: [
              {
                transactionReference: { contains: search, mode: 'insensitive' },
              },
              {
                gatewayTransactionId: { contains: search, mode: 'insensitive' },
              },
              {
                booking: {
                  bookingReference: { contains: search, mode: 'insensitive' },
                },
              },
            ],
          }
        : {}),
    };
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const [rows, total] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(page, limit),
        select: {
          id: true,
          transactionReference: true,
          gatewayTransactionId: true,
          paymentMethod: true,
          paymentChannel: true,
          status: true,
          amount: true,
          platformFee: true,
          currency: true,
          paymentInitiatedAt: true,
          paymentCompletedAt: true,
          paymentFailedAt: true,
          createdAt: true,
          booking: {
            select: {
              id: true,
              bookingReference: true,
              status: true,
              bookingType: true,
              commissionAmount: true,
              trip: {
                select: {
                  id: true,
                  departureTime: true,
                  company: { select: { id: true, name: true } },
                  originCity: { select: { cityName: true } },
                  destinationCity: { select: { cityName: true } },
                },
              },
              refunds: {
                orderBy: { createdAt: 'asc' },
                select: {
                  refundReference: true,
                  refundAmount: true,
                  status: true,
                  createdAt: true,
                  processedAt: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.payment.count({ where }),
    ]);
    const data = rows.map((p) => ({
      id: p.id,
      transactionReference: p.transactionReference,
      gatewayTransactionId: p.gatewayTransactionId,
      method: p.paymentMethod,
      channel: p.paymentChannel,
      status: p.status,
      amount: formatDecimal(p.amount),
      serviceFee: formatDecimal(p.platformFee),
      currency: p.currency,
      initiatedAt: p.paymentInitiatedAt,
      completedAt: p.paymentCompletedAt,
      failedAt: p.paymentFailedAt,
      createdAt: p.createdAt,
      company: p.booking?.trip.company ?? null,
      booking: p.booking
        ? {
            id: p.booking.id,
            bookingReference: p.booking.bookingReference,
            status: p.booking.status,
            bookingType: p.booking.bookingType,
            commission: formatDecimal(p.booking.commissionAmount),
            trip: {
              id: p.booking.trip.id,
              origin: p.booking.trip.originCity.cityName,
              destination: p.booking.trip.destinationCity.cityName,
              departureTime: p.booking.trip.departureTime,
            },
            refunds: p.booking.refunds.map((r) => ({
              refundReference: r.refundReference,
              amount: formatDecimal(r.refundAmount),
              status: r.status,
              createdAt: r.createdAt,
              processedAt: r.processedAt,
            })),
          }
        : null,
    }));
    return buildPaginatedResponse(data, total, page, limit);
  }
}
