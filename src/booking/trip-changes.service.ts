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
import { BlockSeatsDto } from 'src/dto/seat-block.dto';
import {
  assertBusTakesNewTrips,
  TRIP_PLACE_FIELDS,
  findTripConductor,
  placesFromRoute,
  seatNumbersOf,
} from 'src/trip/trip.service';
import { OutboxItem, deliverQueued, queueSms } from 'src/notification/outbox';
import { formatDateTime } from 'src/util/format-date';
import { SeatInventoryService } from './seat-inventory.service';
import { auditActor, recordAudit } from 'src/audit/audit-log';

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

  /**
   * F50 (TC05; user decisions 2026-12-22): the company admin blocks or
   * unblocks AVAILABLE seats of their open trip before it departs. A blocked
   * seat is out of sale for everyone (online and counter) until unblocked.
   */
  async setSeatsBlocked(
    actor: ScopeActor & { userId?: string },
    tripId: string,
    dto: BlockSeatsDto,
    blocked: boolean,
  ) {
    const scope = companyScopeOf(actor);
    const seatNumbers = [...new Set(dto.seatNumbers)];
    return this.prisma.$transaction(async (tx) => {
      // Key share, as bookings take: a trip cancellation or edit (FOR UPDATE)
      // waits, and the seats are then locked in the same order as bookings.
      await tx.$queryRaw`SELECT id FROM trips WHERE id = ${tripId}::uuid FOR KEY SHARE`;
      const trip = await tx.trip.findFirst({
        where: { id: tripId, ...companyFilter(scope) },
        select: {
          id: true,
          status: true,
          departureTime: true,
          companyId: true,
        },
      });
      if (!trip) throw new NotFoundException('Trip not found.');
      const status = trip.status as string as TripStatus;
      if (status === TripStatus.CANCELLED || status === TripStatus.COMPLETED) {
        throw new ConflictException(
          "A cancelled or completed trip's seats can no longer change.",
        );
      }
      if (trip.departureTime.getTime() <= Date.now()) {
        throw new ConflictException(
          'The trip has already departed; its seats can no longer change.',
        );
      }
      const changed = blocked
        ? await this.seatInventory.blockSeats(
            tx,
            tripId,
            seatNumbers,
            actor.userId ?? '',
            dto.reason ?? null,
          )
        : await this.seatInventory.unblockSeats(tx, tripId, seatNumbers);
      const counts = await tx.trip.findUniqueOrThrow({
        where: { id: tripId },
        select: { totalSeats: true, availableSeats: true, bookedSeats: true },
      });
      if (changed.length > 0) {
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: blocked ? 'trip.seats_blocked' : 'trip.seats_unblocked',
          entityType: 'trip',
          entityId: tripId,
          companyId: trip.companyId,
          details: { seats: [...changed].sort() },
        });
      }
      return {
        tripId,
        [blocked ? 'blocked' : 'unblocked']: changed.sort((a, b) =>
          a.localeCompare(b, undefined, { numeric: true }),
        ),
        ...counts,
      };
    }, TX_OPTIONS);
  }

  /** F50: the company's view of a trip's seats, with blocks and bookings. */
  async listSeats(actor: ScopeActor, tripId: string) {
    const scope = companyScopeOf(actor);
    const trip = await this.prisma.trip.findFirst({
      where: { id: tripId, ...companyFilter(scope) },
      select: {
        id: true,
        totalSeats: true,
        availableSeats: true,
        bookedSeats: true,
        tripSeats: {
          // a seat the bus no longer has (F40) is not listed
          where: {
            OR: [{ status: { not: 'BLOCKED' } }, { blockedAt: { not: null } }],
          },
          select: {
            seatNumber: true,
            status: true,
            expiresAt: true,
            blockedAt: true,
            blockReason: true,
            blockedBy: { select: { firstName: true, lastName: true } },
            booking: { select: { bookingReference: true } },
          },
        },
      },
    });
    if (!trip) throw new NotFoundException('Trip not found.');
    const seats = trip.tripSeats
      .sort((a, b) =>
        a.seatNumber.localeCompare(b.seatNumber, undefined, { numeric: true }),
      )
      .map((seat) => ({
        seatNumber: seat.seatNumber,
        status: seat.status,
        heldUntil: seat.status === 'HELD' ? seat.expiresAt : null,
        bookingReference: seat.booking?.bookingReference ?? null,
        blocked: seat.blockedAt
          ? {
              at: seat.blockedAt,
              by: seat.blockedBy
                ? `${seat.blockedBy.firstName} ${seat.blockedBy.lastName}`.trim()
                : null,
              reason: seat.blockReason,
            }
          : null,
      }));
    return {
      tripId: trip.id,
      totalSeats: trip.totalSeats,
      availableSeats: trip.availableSeats,
      bookedSeats: trip.bookedSeats,
      seats,
    };
  }

  async update(
    actor: ScopeActor & { userId?: string },
    tripId: string,
    dto: UpdateTripDto,
  ) {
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

      // The cities and terminals are always the route's (decision 2026-12-27):
      // a new route brings its own, and any sent must match the route the
      // trip will have. The route must belong to the trip's company (F16).
      const routeChanged =
        dto.routeId !== undefined && dto.routeId !== trip.routeId;
      if (
        routeChanged ||
        TRIP_PLACE_FIELDS.some((field) => dto[field] !== undefined)
      ) {
        const route = await tx.route.findFirst({
          where: {
            id: routeChanged ? dto.routeId : trip.routeId,
            companyId: trip.companyId,
          },
          select: {
            id: true,
            originCityId: true,
            destinationCityId: true,
            originTerminalId: true,
            destinationTerminalId: true,
          },
        });
        if (!route) {
          throw new NotFoundException(
            `Route with id = ${dto.routeId ?? trip.routeId} not found`,
          );
        }
        const places = placesFromRoute(route, dto);
        if (routeChanged) data.routeId = route.id;
        for (const field of TRIP_PLACE_FIELDS) {
          if (places[field] !== trip[field]) data[field] = places[field];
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
      // The onboard conductor may change with bookings (crew, not the journey).
      if (
        dto.conductorId !== undefined &&
        dto.conductorId !== trip.conductorId
      ) {
        data.conductorId = dto.conductorId
          ? (await findTripConductor(tx, trip.companyId, dto.conductorId)).id
          : null;
      }
      if (dto.busId !== undefined && dto.busId !== trip.busId) {
        const bus = await tx.bus.findFirst({
          where: { id: dto.busId, companyId: trip.companyId },
          select: {
            id: true,
            seatLayout: true,
            busNumber: true,
            status: true,
          },
        });
        if (!bus) {
          throw new NotFoundException(`Bus with id = ${dto.busId} not found`);
        }
        assertBusTakesNewTrips(bus);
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
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'trip.updated',
        entityType: 'trip',
        entityId: tripId,
        companyId: trip.companyId,
        details: {
          fields: sent.map(([key]) => key).sort(),
          departureMoved,
          activeBookings: active.length,
        },
      });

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
    actor: ScopeActor & { userId?: string },
    tripId: string,
  ): Promise<{ id: string; deleted: true }> {
    const scope = companyScopeOf(actor);
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM trips WHERE id = ${tripId}::uuid FOR UPDATE`;
      const trip = await tx.trip.findFirst({
        where: { id: tripId, ...companyFilter(scope) },
        select: { id: true, companyId: true },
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
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'trip.deleted',
        entityType: 'trip',
        entityId: tripId,
        companyId: trip.companyId,
      });
      return { id: tripId, deleted: true as const };
    }, TX_OPTIONS);
  }
}
