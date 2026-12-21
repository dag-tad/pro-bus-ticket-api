import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { BookingStatus as DbBookingStatus } from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import {
  ScopeActor,
  companyFilter,
  companyScopeOf,
} from 'src/common/company-scope';
import { parsePlatformDateTime } from 'src/common/ethiopian-time';
import { TripStatus } from 'src/enums/trip-status.enum';
import { UpdateTripDto } from 'src/dto/update-trip.dto';
import { seatNumbersOf } from 'src/trip/trip.service';
import { OutboxItem, deliverQueued, queueSms } from 'src/notification/outbox';
import { formatDateTime } from 'src/util/format-date';
import { SeatInventoryService } from './seat-inventory.service';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

/**
 * F40 (user decision): a departure moved by this much or more lets the
 * bookings made before the move be cancelled with the full amount refunded.
 */
export const FREE_CANCELLATION_MOVE_MS = 60 * 60 * 1000;

const MIN_TRIP_MS = 30 * 60 * 1000;

/** Fixed once the trip has an active booking or hold. */
const PLACE_FIELDS = [
  'routeId',
  'originCityId',
  'destinationCityId',
  'originTerminalId',
  'destinationTerminalId',
] as const;

const ACTIVE_BOOKINGS: DbBookingStatus[] = [
  DbBookingStatus.pending,
  DbBookingStatus.confirmed,
];

type Notification = { phone: string; message: string; bookingId: string };

/**
 * Trip edits and deletion by the trip's company (audit F40, user decisions):
 * - a trip with no active booking or hold can be edited freely before it
 *   departs;
 * - once it has one, its route, cities and terminals are fixed; the driver,
 *   the bus (if it has every booked or held seat number) and the times can
 *   still change, and a new fare applies to new bookings only;
 * - a moved departure is sent to the bookers and passengers by SMS; a move of
 *   an hour or more lets them cancel with the full amount refunded;
 * - only a trip that never had a booking can be deleted; any other is
 *   cancelled (BookingCancellationService.cancelTrip).
 */
@Injectable()
export class TripChangesService {
  private readonly logger = new Logger(TripChangesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly seatInventory: SeatInventoryService,
  ) {}

  async update(actor: ScopeActor, tripId: string, dto: UpdateTripDto) {
    const scope = companyScopeOf(actor);
    const sent = Object.entries(dto).filter(([, v]) => v !== undefined);
    if (sent.length === 0) {
      throw new BadRequestException('Nothing to change.');
    }
    const notifications: Notification[] = [];
    let outbox: OutboxItem[] = [];

    const updated = await this.prisma.$transaction(async (tx) => {
      // Bookings take a key-share lock on the trip (F40): none starts or ends
      // halfway through this change.
      await tx.$queryRaw`SELECT id FROM trips WHERE id = ${tripId}::uuid FOR UPDATE`;
      const trip = await tx.trip.findFirst({
        where: { id: tripId, ...companyFilter(scope) },
        include: {
          company: { select: { name: true } },
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
        },
      });
      if (!trip) {
        throw new NotFoundException('Trip not found.');
      }
      const status = trip.status as string as TripStatus;
      if (status === TripStatus.CANCELLED || status === TripStatus.COMPLETED) {
        throw new ConflictException(
          'A cancelled or completed trip cannot be edited.',
        );
      }
      const now = new Date();
      if (trip.departureTime.getTime() <= now.getTime()) {
        throw new ConflictException(
          'The trip has already departed; it can no longer be edited.',
        );
      }

      const active = await tx.booking.findMany({
        where: { tripId, status: { in: ACTIVE_BOOKINGS } },
        select: {
          id: true,
          status: true,
          bookingReference: true,
          contactPhone: true,
          passengers: {
            where: { cancelledAt: null },
            select: {
              seatNumber: true,
              ticketNumber: true,
              passenger: { select: { fullName: true, phoneNumber: true } },
            },
          },
        },
        orderBy: { id: 'asc' },
      });
      const moved = PLACE_FIELDS.filter(
        (field) => dto[field] !== undefined && dto[field] !== trip[field],
      );
      if (active.length > 0 && moved.length > 0) {
        throw new ConflictException(
          'This trip has bookings: its route, cities and terminals can no longer change. Cancel the trip instead.',
        );
      }

      const data: Prisma.TripUncheckedUpdateInput = {};
      for (const field of moved) data[field] = dto[field];

      // The bus, driver and route must belong to the trip's company (F16).
      if (dto.routeId !== undefined && dto.routeId !== trip.routeId) {
        const route = await tx.route.findFirst({
          where: { id: dto.routeId, companyId: trip.companyId },
          select: { id: true },
        });
        if (!route) {
          throw new NotFoundException(
            `Route with id = ${dto.routeId} not found`,
          );
        }
      }
      if (dto.driverId !== undefined && dto.driverId !== trip.driverId) {
        const driver = await tx.driver.findFirst({
          where: { id: dto.driverId, companyId: trip.companyId },
          select: { id: true },
        });
        if (!driver) {
          throw new NotFoundException(
            `Driver with id = ${dto.driverId} not found`,
          );
        }
        data.driverId = driver.id;
      }
      if (dto.busId !== undefined && dto.busId !== trip.busId) {
        const bus = await tx.bus.findFirst({
          where: { id: dto.busId, companyId: trip.companyId },
          select: { id: true, seatLayout: true },
        });
        if (!bus) {
          throw new NotFoundException(`Bus with id = ${dto.busId} not found`);
        }
        await this.seatInventory.changeLayout(
          tx,
          tripId,
          seatNumbersOf(bus.seatLayout),
        );
        data.busId = bus.id;
      }

      const departure = dto.departureDateTime
        ? parsePlatformDateTime(dto.departureDateTime)
        : trip.departureTime;
      const arrival = dto.arrivalDateTime
        ? parsePlatformDateTime(dto.arrivalDateTime)
        : trip.arrivalTime;
      if (!departure || !arrival) {
        throw new BadRequestException(
          'Date must be in format: YYYY-MM-DDTHH:MM',
        );
      }
      const departureMoved =
        departure.getTime() !== trip.departureTime.getTime();
      if (departureMoved && departure.getTime() <= now.getTime()) {
        throw new BadRequestException('The departure must be in the future.');
      }
      if (arrival.getTime() - departure.getTime() < MIN_TRIP_MS) {
        throw new BadRequestException(
          'Arrival must be at least 30 minutes after departure',
        );
      }
      if (dto.departureDateTime) data.departureTime = departure;
      if (dto.arrivalDateTime) data.arrivalTime = arrival;
      if (dto.estimatedDuration !== undefined) {
        data.estimatedDuration = dto.estimatedDuration;
      }
      // Bookings are charged baseFare (F05): new bookings pay the new fare;
      // the amounts of existing ones are stored on them and do not change.
      if (dto.fare !== undefined) {
        data.baseFare = dto.fare;
        data.currentFare = dto.fare;
      }

      const saved = await tx.trip.update({ where: { id: tripId }, data });

      if (departureMoved && active.length > 0) {
        const big =
          Math.abs(departure.getTime() - trip.departureTime.getTime()) >=
          FREE_CANCELLATION_MOVE_MS;
        if (big) {
          await tx.booking.updateMany({
            where: { tripId, status: { in: ACTIVE_BOOKINGS } },
            data: { scheduleChangedAt: now },
          });
        }
        const company = trip.company.name;
        const journey = `${trip.originCity.cityName} -> ${trip.destinationCity.cityName}`;
        const when = `now departs ${formatDateTime(departure)} instead of ${formatDateTime(trip.departureTime)}`;
        const offer = big ? ' You may cancel it with a full refund.' : '';
        for (const booking of active) {
          if (booking.contactPhone) {
            notifications.push({
              bookingId: booking.id,
              phone: booking.contactPhone,
              message: `${company}: your trip ${journey} (booking ${booking.bookingReference}) ${when}.${offer}`,
            });
          }
          if (booking.status !== DbBookingStatus.confirmed) continue;
          for (const p of booking.passengers) {
            const own = p.passenger.phoneNumber?.trim();
            if (own && own !== booking.contactPhone) {
              notifications.push({
                bookingId: booking.id,
                phone: own,
                message: `Dear ${p.passenger.fullName}. Your trip ${journey} with ${company} (ticket no. ${p.ticketNumber ?? '-'}, seat ${p.seatNumber}) ${when}.`,
              });
            }
          }
        }
      }

      // F44: recorded with the change; sent after commit.
      outbox = await queueSms(
        tx,
        notifications.map((n) => ({
          ...n,
          kind: 'schedule_change' as const,
          tripId,
        })),
      );

      return saved;
    }, TX_OPTIONS);

    void deliverQueued(this.prisma, outbox).then((sent) => {
      if (sent < outbox.length) {
        this.logger.error(
          `Schedule change SMS failed for trip ${tripId}; it will be retried`,
        );
      }
    });
    return {
      ...updated,
      baseFare: formatDecimal(updated.baseFare),
      currentFare: formatDecimal(updated.currentFare),
    };
  }

  /** Deletes a trip that never had a booking (a mistake); 409 otherwise. */
  async remove(
    actor: ScopeActor,
    tripId: string,
  ): Promise<{ id: string; deleted: true }> {
    const scope = companyScopeOf(actor);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM trips WHERE id = ${tripId}::uuid FOR UPDATE`;
      const trip = await tx.trip.findFirst({
        where: { id: tripId, ...companyFilter(scope) },
        select: { id: true },
      });
      if (!trip) {
        throw new NotFoundException('Trip not found.');
      }
      const booked = await tx.booking.count({ where: { tripId } });
      if (booked > 0) {
        throw new ConflictException(
          'This trip has bookings and cannot be deleted. Cancel it instead.',
        );
      }
      // Its seats, policies and rating requests go with it (ON DELETE CASCADE).
      await tx.trip.delete({ where: { id: tripId } });
      return { id: tripId, deleted: true as const };
    }, TX_OPTIONS);
  }
}
