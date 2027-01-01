import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import {
  BookingStatus as DbBookingStatus,
  CompanyStatus as DbCompanyStatus,
  PaymentMethod as DbPaymentMethod,
  TripStatus as DbTripStatus,
} from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import {
  ethiopianDayFrom,
  ethiopianDayOf,
  ethiopianDayRange,
} from 'src/common/ethiopian-time';
import { phoneSpellings } from 'src/common/ethiopian-phone';
import {
  SalesBookingDto,
  type SalesCancellationReasonCode,
} from 'src/dto/sales.dto';
import { activeQrToken } from './boarding-token';
import { BOOKING_REFERENCE_PATTERN } from './booking-reference';
import { BookingService, gatewayOf } from './booking.service';
import { BookingCancellationService } from './booking-cancellation.service';
import { BookingLookupLimiter } from './lookup-limiter';

export type SalesActor = {
  userId?: string;
  role?: string;
  realm?: string;
  companyId?: string | null;
};

const OPEN_TRIP_STATUSES: DbTripStatus[] = [
  DbTripStatus.scheduled,
  DbTripStatus.on_time,
  DbTripStatus.delayed,
];

const bySeat = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });

const TICKET_NUMBER = /^\d{6}$/;

export const SALES_LOOKUP_NOT_FOUND = 'No ticket matches these details.';

/** A booking the sales person made, as the list and the detail show it. */
const salesBookingSelect = {
  id: true,
  bookingReference: true,
  bookingType: true,
  status: true,
  totalAmount: true,
  contactName: true,
  contactPhone: true,
  expiresAt: true,
  createdAt: true,
  payments: {
    select: { paymentMethod: true, status: true, paymentMetadata: true },
    orderBy: { createdAt: 'desc' },
    take: 1,
  },
  trip: {
    select: {
      id: true,
      departureTime: true,
      arrivalTime: true,
      originCity: { select: { cityName: true } },
      destinationCity: { select: { cityName: true } },
      bus: { select: { plateNumber: true, busNumber: true } },
    },
  },
  passengers: {
    select: {
      seatNumber: true,
      ticketNumber: true,
      cancelledAt: true,
      isBoarded: true,
      passenger: { select: { fullName: true, phoneNumber: true } },
    },
  },
} satisfies Prisma.BookingSelect;

type SalesBookingRow = Prisma.BookingGetPayload<{
  select: typeof salesBookingSelect;
}>;

function formatSalesBooking(row: SalesBookingRow) {
  const payment = row.payments[0];
  const gateway = payment ? gatewayOf(payment.paymentMetadata) : null;
  return {
    id: row.id,
    bookingReference: row.bookingReference,
    bookingType: row.bookingType,
    status: row.status,
    totalAmount: formatDecimal(row.totalAmount),
    payment: payment?.paymentMethod === 'cash' ? 'cash' : 'starpay',
    // The gateway that took (or is taking) the money: cash, starpay or chapa.
    paymentGateway: payment?.paymentMethod === 'cash' ? 'cash' : gateway,
    paymentStatus: payment?.status ?? null,
    customer: { name: row.contactName, phone: row.contactPhone },
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    trip: {
      id: row.trip.id,
      origin: row.trip.originCity.cityName,
      destination: row.trip.destinationCity.cityName,
      departureTime: row.trip.departureTime,
      arrivalTime: row.trip.arrivalTime,
      busNumber: row.trip.bus.busNumber,
      plateNumber: row.trip.bus.plateNumber,
    },
    passengers: row.passengers
      .map((p) => ({
        passengerName: p.passenger.fullName,
        phone: p.passenger.phoneNumber,
        seat: p.seatNumber,
        ticketNumber: p.ticketNumber,
        cancelled: p.cancelledAt !== null,
        boarded: p.isBoarded,
      }))
      .sort((a, b) => bySeat(a.seat, b.seat)),
  };
}

/**
 * Sales staff (audit F31, SP03, SP04): their company's trips, counter sales
 * paid by StarPay (USSD push to the customer) or cash, and the bookings they
 * made.
 */
@Injectable()
export class SalesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bookings: BookingService,
    private readonly cancellations: BookingCancellationService,
    private readonly lookupLimiter: BookingLookupLimiter,
  ) {}

  /** The sales person and their company; a sales user without one is 403. */
  seller(actor: SalesActor) {
    if (!actor.userId || !actor.companyId) {
      throw new ForbiddenException('Your account is not linked to a company.');
    }
    return { userId: actor.userId, companyId: actor.companyId };
  }

  /** Open trips of the company that have not departed, soonest first. */
  async listTrips(
    actor: SalesActor,
    query: {
      date?: string;
      originCityId?: string;
      destinationCityId?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const { companyId } = this.seller(actor);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const now = new Date();
    // F36: an Ethiopian day
    const day = query.date ? ethiopianDayFrom(query.date) : null;
    if (query.date && !day) {
      throw new BadRequestException('date must be a real date.');
    }
    const departure: Prisma.DateTimeFilter = day ? ethiopianDayRange(day) : {};
    const where: Prisma.TripWhereInput = {
      companyId,
      status: { in: OPEN_TRIP_STATUSES },
      // F34: a company that is not ACTIVE takes no bookings
      company: { status: DbCompanyStatus.ACTIVE },
      AND: [{ departureTime: { gt: now } }, { departureTime: departure }],
      ...(query.originCityId ? { originCityId: query.originCityId } : {}),
      ...(query.destinationCityId
        ? { destinationCityId: query.destinationCityId }
        : {}),
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.trip.findMany({
        where,
        select: {
          id: true,
          departureTime: true,
          arrivalTime: true,
          status: true,
          baseFare: true,
          totalSeats: true,
          availableSeats: true,
          delayMinutes: true,
          delayReason: true,
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
          originTerminal: { select: { name: true } },
          destinationTerminal: { select: { name: true } },
          bus: {
            select: {
              plateNumber: true,
              busNumber: true,
              model: { select: { class: true } },
            },
          },
        },
        orderBy: [{ departureTime: 'asc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.trip.count({ where }),
    ]);
    return buildPaginatedResponse(
      rows.map((trip) => ({
        id: trip.id,
        origin: trip.originCity.cityName,
        destination: trip.destinationCity.cityName,
        departureTime: trip.departureTime,
        arrivalTime: trip.arrivalTime,
        status: trip.status,
        fare: formatDecimal(trip.baseFare),
        totalSeats: trip.totalSeats,
        availableSeats: trip.availableSeats,
        plateNumber: trip.bus.plateNumber,
        busNumber: trip.bus.busNumber,
        // Mobile sales dashboard (2027-01-01): the coach class for its filter.
        busClass: trip.bus.model.class,
        // Mobile trips page (2027-01-01): terminals and the announced delay.
        originTerminal: trip.originTerminal.name,
        destinationTerminal: trip.destinationTerminal.name,
        delayMinutes: trip.status === 'delayed' ? trip.delayMinutes : null,
        delayReason: trip.status === 'delayed' ? trip.delayReason : null,
      })),
      totalItems,
      page,
      limit,
    );
  }

  /** A counter sale on one of the company's trips. */
  async createBooking(actor: SalesActor, dto: SalesBookingDto) {
    const { userId, companyId } = this.seller(actor);
    const { payment, ...booking } = dto;
    return this.bookings.createBooking(booking, null, {
      salesUserId: userId,
      companyId,
      payment,
    });
  }

  /** Step 1 of a sales cancellation (SP05): a code to the booker. */
  /** Before step 1: the booking, its seats and the refund (nothing changed). */
  /** The refund of cancelling `seats` (every remaining seat when omitted) now. */
  async quoteCancellation(
    actor: SalesActor,
    reference: string,
    seats?: string[],
  ) {
    return this.cancellations.quoteSalesCancellation(
      this.seller(actor),
      reference,
      seats,
    );
  }

  /** Step 1: the code to the booker; audit-logged (user decision 2027-01-01). */
  async requestCancellationCode(actor: SalesActor, reference: string) {
    return this.cancellations.requestSalesCancellationCode(
      { ...this.seller(actor), role: actor.role },
      reference,
    );
  }

  /** Step 2: the booker's code; the refund follows the F29 policy. */
  async confirmCancellation(
    actor: SalesActor,
    reference: string,
    code: string,
    seats?: string[],
    reason?: SalesCancellationReasonCode,
  ) {
    return this.cancellations.confirmSalesCancellation(
      this.seller(actor),
      reference,
      code,
      seats,
      reason,
    );
  }

  /**
   * The sales person's dashboard (SP02, user decision: the fare only): for the
   * bookings they made in the period (by booking date, Ethiopian days), the tickets
   * sold and their fare, without the service fee, by payment; tickets of
   * those bookings that were cancelled since; bookings still waiting for
   * payment.
   */
  async dashboard(actor: SalesActor, query: { from?: string; to?: string }) {
    const { userId, companyId } = this.seller(actor);
    // F36: Ethiopian days
    const today = ethiopianDayOf(new Date());
    const from = query.from ?? query.to ?? today;
    const to = query.to ?? query.from ?? today;
    if (!ethiopianDayFrom(from) || !ethiopianDayFrom(to)) {
      throw new BadRequestException('from and to must be real dates.');
    }
    const { gte: start, lte: end } = ethiopianDayRange(from, to);
    if (start > end) {
      throw new BadRequestException('from must not be after to.');
    }

    const made: Prisma.BookingWhereInput = {
      createdById: userId,
      trip: { companyId },
      createdAt: { gte: start, lte: end },
    };
    const paid: Prisma.BookingWhereInput = {
      ...made,
      status: { in: [DbBookingStatus.confirmed, DbBookingStatus.completed] },
    };
    const sold = (byPayment: Prisma.BookingWhereInput = {}) =>
      this.prisma.bookingPassenger.aggregate({
        where: { cancelledAt: null, booking: { ...paid, ...byPayment } },
        _count: { _all: true },
        _sum: { totalAmount: true, platformFee: true },
      });
    const cash: Prisma.BookingWhereInput = {
      payments: { some: { paymentMethod: DbPaymentMethod.cash } },
    };
    const notCash: Prisma.BookingWhereInput = {
      payments: { none: { paymentMethod: DbPaymentMethod.cash } },
    };

    const [all, byCash, byStarpay, cancelledTickets, pendingBookings] =
      await Promise.all([
        sold(),
        sold(cash),
        sold(notCash),
        this.prisma.bookingPassenger.count({
          where: { cancelledAt: { not: null }, booking: made },
        }),
        this.prisma.booking.count({
          where: { ...made, status: DbBookingStatus.pending },
        }),
      ]);
    const fare = (row: typeof all) =>
      formatDecimal(
        new Prisma.Decimal(row._sum.totalAmount ?? 0).minus(
          row._sum.platformFee ?? 0,
        ),
      );
    return {
      from,
      to,
      ticketsSold: all._count._all,
      fareTotal: fare(all),
      byPayment: {
        cash: { tickets: byCash._count._all, fare: fare(byCash) },
        starpay: { tickets: byStarpay._count._all, fare: fare(byStarpay) },
      },
      cancelledTickets,
      pendingBookings,
    };
  }

  /** The bookings the sales person made, newest first. */
  async listMyBookings(
    actor: SalesActor,
    query: { page?: number; limit?: number },
  ) {
    const { userId, companyId } = this.seller(actor);
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.BookingWhereInput = {
      createdById: userId,
      trip: { companyId },
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        select: salesBookingSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.booking.count({ where }),
    ]);
    return buildPaginatedResponse(
      rows.map(formatSalesBooking),
      totalItems,
      page,
      limit,
    );
  }

  /**
   * One booking the sales person made (the issued-ticket page), with the full
   * ticket numbers so they can read one out to a passenger whose SMS did not
   * arrive (user decision 2026-12-23). Anyone else's booking is 404.
   */
  async getMyBooking(actor: SalesActor, reference: string) {
    const { userId, companyId } = this.seller(actor);
    const bookingReference = String(reference ?? '')
      .trim()
      .toUpperCase();
    const row = BOOKING_REFERENCE_PATTERN.test(bookingReference)
      ? await this.prisma.booking.findFirst({
          where: { bookingReference, createdById: userId, trip: { companyId } },
          select: salesBookingSelect,
        })
      : null;
    if (!row) throw new NotFoundException('Booking not found.');
    // Mobile sales checkout (user decision 2027-01-01): each seat's QR for the
    // customer to scan or photograph, only while it can still be used.
    const tokens = await this.prisma.bookingPassenger.findMany({
      where: { bookingId: row.id },
      select: {
        seatNumber: true,
        boardingToken: true,
        cancelledAt: true,
        isBoarded: true,
      },
    });
    const qrBySeat = new Map(
      tokens.map((t) => [t.seatNumber, activeQrToken(row.status, t)]),
    );
    const booking = formatSalesBooking(row);
    return {
      ...booking,
      passengers: booking.passengers.map((p) => ({
        ...p,
        qrToken: qrBySeat.get(p.seat) ?? null,
      })),
    };
  }

  /**
   * Quick ticket lookup (user decision 2026-12-29): a booking reference or a
   * 6-digit ticket number, with the passenger's or the booker's phone, among
   * the bookings on the seller's company's trips (online, by other sellers or
   * their own). Ticket numbers come back as their last three digits only.
   * Failed lookups are limited like the public lookup (F27), per phone and per
   * reference or number. No match, another company's booking or a wrong phone
   * are the same 404.
   */
  async lookupTicket(
    actor: SalesActor,
    query: { query?: unknown; phone?: unknown },
  ) {
    const { userId, companyId } = this.seller(actor);
    // F53: a repeated query parameter arrives as an array
    if (typeof query.query !== 'string' || !query.query.trim()) {
      throw new BadRequestException(
        'Enter a booking reference or a 6-digit ticket number.',
      );
    }
    if (typeof query.phone !== 'string' || !query.phone.trim()) {
      throw new BadRequestException('The phone number is required.');
    }
    const key = query.query.replace(/\s/g, '').toUpperCase();
    const byReference = BOOKING_REFERENCE_PATTERN.test(key);
    if (!byReference && !TICKET_NUMBER.test(key)) {
      throw new BadRequestException(
        'Enter a booking reference or a 6-digit ticket number.',
      );
    }
    const phone = query.phone;
    const phones = phoneSpellings(phone);
    const phoneMatches = (value: string | null) =>
      !!value && phones.includes(value);

    const select = {
      bookingReference: true,
      status: true,
      contactName: true,
      contactPhone: true,
      createdById: true,
      trip: {
        select: {
          departureTime: true,
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
          bus: { select: { busNumber: true } },
        },
      },
      passengers: {
        select: {
          seatNumber: true,
          ticketNumber: true,
          cancelledAt: true,
          isBoarded: true,
          passenger: { select: { fullName: true, phoneNumber: true } },
        },
      },
    } satisfies Prisma.BookingSelect;

    const found = await this.lookupLimiter.attempt(
      phone,
      byReference ? `reference:${key}` : `ticket:${key}`,
      async () => {
        const rows = await this.prisma.booking.findMany({
          where: {
            trip: { companyId },
            ...(byReference
              ? { bookingReference: key }
              : { passengers: { some: { ticketNumber: key } } }),
          },
          select,
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          take: 20,
        });
        const matches = rows.flatMap((row) => {
          const isContact = phoneMatches(row.contactPhone);
          // By number: the seats with that number. Either way, the phone must
          // be the booker's or that passenger's own.
          const seats = byReference
            ? row.passengers
            : row.passengers.filter((p) => p.ticketNumber === key);
          const shown = isContact
            ? seats
            : seats.filter((p) => phoneMatches(p.passenger.phoneNumber));
          return shown.length > 0 ? [{ row, passengers: shown }] : [];
        });
        return matches.length > 0 ? matches : null;
      },
    );
    if (!found) throw new NotFoundException(SALES_LOOKUP_NOT_FOUND);

    return found.map(({ row, passengers }) => ({
      bookingReference: row.bookingReference,
      status: row.status,
      bookedBy: row.contactName,
      soldByYou: row.createdById === userId,
      trip: {
        origin: row.trip.originCity.cityName,
        destination: row.trip.destinationCity.cityName,
        departureTime: row.trip.departureTime,
        busNumber: row.trip.bus.busNumber,
      },
      passengers: passengers
        .map((p) => ({
          passengerName: p.passenger.fullName,
          seat: p.seatNumber,
          // Boarding credentials: the last three digits only on this screen.
          ticketEnding: p.ticketNumber ? p.ticketNumber.slice(-3) : null,
          cancelled: p.cancelledAt !== null,
          boarded: p.isBoarded,
        }))
        .sort((a, b) => bySeat(a.seat, b.seat)),
    }));
  }
}
