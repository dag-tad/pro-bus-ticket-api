import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { TripStatus as DbTripStatus } from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { SalesBookingDto } from 'src/dto/sales.dto';
import { BookingService } from './booking.service';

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
    const departure: Prisma.DateTimeFilter = query.date
      ? {
          gte: new Date(`${query.date}T00:00:00.000Z`),
          lte: new Date(`${query.date}T23:59:59.999Z`),
        }
      : {};
    const where: Prisma.TripWhereInput = {
      companyId,
      status: { in: OPEN_TRIP_STATUSES },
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
