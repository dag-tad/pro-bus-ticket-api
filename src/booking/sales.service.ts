import {
  BadRequestException,
  ForbiddenException,
  Injectable,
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
import { SalesBookingDto } from 'src/dto/sales.dto';
import { BookingService } from './booking.service';
import { BookingCancellationService } from './booking-cancellation.service';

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
  ) {}

  /** The sales person and their company; a sales user without one is 403. */
  private seller(actor: SalesActor) {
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
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
          bus: { select: { plateNumber: true, busNumber: true } },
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
  async requestCancellationCode(actor: SalesActor, reference: string) {
    return this.cancellations.requestSalesCancellationCode(
      this.seller(actor),
      reference,
    );
  }

  /** Step 2: the booker's code; the refund follows the F29 policy. */
  async confirmCancellation(
    actor: SalesActor,
    reference: string,
    code: string,
    seats?: string[],
  ) {
    return this.cancellations.confirmSalesCancellation(
      this.seller(actor),
      reference,
      code,
      seats,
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
        select: {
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
            select: { paymentMethod: true, status: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
          trip: {
            select: {
              id: true,
              departureTime: true,
              originCity: { select: { cityName: true } },
              destinationCity: { select: { cityName: true } },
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
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.booking.count({ where }),
    ]);
    return buildPaginatedResponse(
      rows.map((row) => ({
        id: row.id,
        bookingReference: row.bookingReference,
        bookingType: row.bookingType,
        status: row.status,
        totalAmount: formatDecimal(row.totalAmount),
        payment: row.payments[0]?.paymentMethod === 'cash' ? 'cash' : 'starpay',
        paymentStatus: row.payments[0]?.status ?? null,
        customer: { name: row.contactName, phone: row.contactPhone },
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
        trip: {
          id: row.trip.id,
          origin: row.trip.originCity.cityName,
          destination: row.trip.destinationCity.cityName,
          departureTime: row.trip.departureTime,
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
      })),
      totalItems,
      page,
      limit,
    );
  }
}
