import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import {
  BookingStatus as DbBookingStatus,
  BusStatus as DbBusStatus,
  TripStatus as DbTripStatus,
} from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { companyFilter, type ScopeActor } from 'src/common/company-scope';
import { ethiopianDayOf, ethiopianDayRange } from 'src/common/ethiopian-time';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { TripStatus } from 'src/enums/trip-status.enum';
import { auditActor, recordAudit } from 'src/audit/audit-log';
import {
  deliverQueued,
  queueSms,
  type OutboxItem,
} from 'src/notification/outbox';
import { formatDateTime } from 'src/util/format-date';
import {
  MAX_TRIP_REASON_LENGTH,
  TripListQueryDto,
  UpdateTripLiveStatusDto,
} from 'src/dto/trip-portal.dto';
import { TRIP_CONDUCTOR_ROLES } from './trip.service';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

const OPEN_STATUSES: DbTripStatus[] = [
  DbTripStatus.scheduled,
  DbTripStatus.on_time,
  DbTripStatus.delayed,
];
const ACTIVE_BOOKINGS: DbBookingStatus[] = [
  DbBookingStatus.pending,
  DbBookingStatus.confirmed,
];

/** Company staff who read their own company's trips (decision 2026-12-27). */
const COMPANY_READERS: readonly string[] = [
  ROLE.COMPANY_ADMIN,
  ROLE.SALES,
  ROLE.DRIVER,
  ROLE.CONDUCTOR,
  ROLE.CHECKER,
];

/**
 * Who reads which trips (decision 2026-12-27):
 * - a super admin and passengers (passenger and proxy-booker realms) read
 *   every company's trips;
 * - company staff (admin, sales, driver, conductor, checker) read their own
 *   company's only;
 * - crew names, phones and licences are for company staff and the super
 *   admin, never for passengers.
 */
export type TripReader = { companyId: string | null; crew: boolean };

export function tripReaderOf(actor: ScopeActor): TripReader {
  if (
    actor.realm === (REALM.PASSANGER as string) ||
    actor.realm === (REALM.PROXY_BOOKER as string)
  ) {
    return { companyId: null, crew: false };
  }
  if (
    actor.realm === (REALM.SYSTEM as string) &&
    actor.role === (ROLE.SUPER_ADMIN as string)
  ) {
    return { companyId: null, crew: true };
  }
  if (
    actor.realm === (REALM.TRANSPORT_COMPANY as string) &&
    COMPANY_READERS.includes(actor.role ?? '') &&
    actor.companyId
  ) {
    return { companyId: actor.companyId, crew: true };
  }
  throw new ForbiddenException("You don't have access to this resource.");
}

/** The short code the trip pages show and search: TRP- and the id's first 6. */
export function tripCode(id: string): string {
  return `TRP-${id.slice(0, 6).toUpperCase()}`;
}

const personName = (p: { firstName: string; lastName: string }) =>
  `${p.firstName} ${p.lastName}`.trim();

const cardSelect = {
  id: true,
  status: true,
  delayMinutes: true,
  delayReason: true,
  departureTime: true,
  arrivalTime: true,
  estimatedDuration: true,
  currentFare: true,
  totalSeats: true,
  availableSeats: true,
  bookedSeats: true,
  routeId: true,
  company: { select: { id: true, name: true } },
  originCity: { select: { id: true, cityName: true } },
  destinationCity: { select: { id: true, cityName: true } },
  originTerminal: { select: { id: true, name: true } },
  destinationTerminal: { select: { id: true, name: true } },
  bus: { select: { id: true, busNumber: true, plateNumber: true } },
  driver: {
    select: { id: true, user: { select: { firstName: true, lastName: true } } },
  },
  conductor: { select: { id: true, firstName: true, lastName: true } },
} satisfies Prisma.TripSelect;

const detailSelect = {
  ...cardSelect,
  baseFare: true,
  cancelledAt: true,
  cancellationReason: true,
  completedAt: true,
  createdAt: true,
  updatedAt: true,
  bus: {
    select: {
      id: true,
      busNumber: true,
      plateNumber: true,
      status: true,
      model: {
        select: {
          model: true,
          manufacturer: true,
          class: true,
          amenities: true,
        },
      },
    },
  },
  route: {
    select: {
      id: true,
      distance: true,
      description: true,
      price: true,
      estimatedDurationMinutes: true,
      isActive: true,
    },
  },
  driver: {
    select: {
      id: true,
      licenseNumber: true,
      status: true,
      user: { select: { firstName: true, lastName: true, phone: true } },
    },
  },
  conductor: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      phone: true,
      role: true,
    },
  },
} satisfies Prisma.TripSelect;

type CardRow = Prisma.TripGetPayload<{ select: typeof cardSelect }>;
type DetailRow = Prisma.TripGetPayload<{ select: typeof detailSelect }>;

function card(trip: CardRow | DetailRow, crew: boolean) {
  return {
    id: trip.id,
    code: tripCode(trip.id),
    status: trip.status,
    delayMinutes: trip.delayMinutes,
    delayReason: trip.delayReason,
    departureTime: trip.departureTime,
    arrivalTime: trip.arrivalTime,
    estimatedDuration: trip.estimatedDuration,
    fare: formatDecimal(trip.currentFare),
    totalSeats: trip.totalSeats,
    availableSeats: trip.availableSeats,
    bookedSeats: trip.bookedSeats,
    routeId: trip.routeId,
    company: trip.company,
    origin: {
      cityId: trip.originCity.id,
      city: trip.originCity.cityName,
      terminalId: trip.originTerminal.id,
      terminal: trip.originTerminal.name,
    },
    destination: {
      cityId: trip.destinationCity.id,
      city: trip.destinationCity.cityName,
      terminalId: trip.destinationTerminal.id,
      terminal: trip.destinationTerminal.name,
    },
    bus: {
      id: trip.bus.id,
      busNumber: trip.bus.busNumber,
      plateNumber: trip.bus.plateNumber,
    },
    crew: crew
      ? {
          driver: { id: trip.driver.id, name: personName(trip.driver.user) },
          conductor: trip.conductor
            ? { id: trip.conductor.id, name: personName(trip.conductor) }
            : null,
        }
      : null,
  };
}

export type TripCard = ReturnType<typeof card>;

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Numbered seats of a layout, without throwing on a broken one (form options). */
function seatCount(layout: Prisma.JsonValue): number {
  if (!Array.isArray(layout)) return 0;
  let n = 0;
  for (const row of layout) {
    if (!Array.isArray(row)) continue;
    for (const cell of row as { seatNumber?: unknown }[]) {
      const s = cell?.seatNumber;
      if ((typeof s === 'string' && s !== '') || typeof s === 'number') n += 1;
    }
  }
  return n;
}

@Injectable()
export class TripPortalService {
  private readonly logger = new Logger(TripPortalService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** One word of the search: any field it may match, for this reader. */
  private async wordFilter(
    word: string,
    reader: TripReader,
  ): Promise<Prisma.TripWhereInput> {
    const contains = { contains: word, mode: 'insensitive' as const };
    const or: Prisma.TripWhereInput[] = [
      { originCity: { cityName: contains } },
      { destinationCity: { cityName: contains } },
      { originTerminal: { name: contains } },
      { destinationTerminal: { name: contains } },
      { bus: { busNumber: contains } },
      { bus: { plateNumber: contains } },
      { company: { name: contains } },
      { delayReason: contains },
    ];
    if (reader.crew) {
      or.push(
        { driver: { user: { firstName: contains } } },
        { driver: { user: { lastName: contains } } },
        { conductor: { firstName: contains } },
        { conductor: { lastName: contains } },
      );
    }
    // The trip code is derived from the id (a uuid column, no LIKE in Prisma).
    if (/^(trp-?)?[0-9a-f-]{2,}$/i.test(word)) {
      const pattern = `%${escapeLike(word.replace(/^trp-?/i, ''))}%`;
      const rows = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM trips
        WHERE upper(left(id::text, 6)) ILIKE ${pattern}
        ${reader.companyId ? Prisma.sql`AND "companyId" = ${reader.companyId}::uuid` : Prisma.empty}
        LIMIT 500`;
      if (rows.length > 0) or.push({ id: { in: rows.map((r) => r.id) } });
    }
    return { OR: or };
  }

  /** The trip pages' list, latest departure first. */
  async list(actor: ScopeActor, query: TripListQueryDto) {
    const reader = tripReaderOf(actor);
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const words = (query.search ?? '').split(/\s+/).filter(Boolean).slice(0, 5);
    const where: Prisma.TripWhereInput = {
      ...companyFilter(reader.companyId),
      ...(query.status
        ? { status: query.status as string as DbTripStatus }
        : {}),
      ...(words.length
        ? {
            AND: await Promise.all(
              words.map((w) => this.wordFilter(w, reader)),
            ),
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.trip.findMany({
        where,
        select: cardSelect,
        orderBy: [{ departureTime: 'desc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.trip.count({ where }),
    ]);
    return buildPaginatedResponse(
      rows.map((row) => card(row, reader.crew)),
      total,
      page,
      limit,
    );
  }

  /**
   * The summary cards: trips by status, today's departures (Ethiopian day),
   * and the open trips still to depart with their free seats.
   */
  async overview(actor: ScopeActor, now = new Date()) {
    const reader = tripReaderOf(actor);
    const scope = companyFilter(reader.companyId);
    const upcoming: Prisma.TripWhereInput = {
      ...scope,
      status: { in: OPEN_STATUSES },
      departureTime: { gt: now },
    };
    const [grouped, today, seats, bookable] = await Promise.all([
      this.prisma.trip.groupBy({
        by: ['status'],
        where: scope,
        _count: { _all: true },
      }),
      this.prisma.trip.count({
        where: {
          ...scope,
          departureTime: ethiopianDayRange(ethiopianDayOf(now)),
        },
      }),
      this.prisma.trip.aggregate({
        where: upcoming,
        _count: { _all: true },
        _sum: { availableSeats: true, totalSeats: true },
      }),
      this.prisma.trip.count({
        where: { ...upcoming, availableSeats: { gt: 0 } },
      }),
    ]);
    const byStatus = Object.fromEntries(
      Object.values(TripStatus).map((status) => [status, 0]),
    ) as Record<TripStatus, number>;
    for (const row of grouped) {
      byStatus[row.status as string as TripStatus] = row._count._all;
    }
    return {
      total: grouped.reduce((sum, row) => sum + row._count._all, 0),
      byStatus,
      today,
      upcoming: {
        trips: seats._count._all,
        availableSeats: seats._sum.availableSeats ?? 0,
        totalSeats: seats._sum.totalSeats ?? 0,
      },
      bookable,
    };
  }

  /** One trip for the detail and manage pages. 404 outside the reader's scope. */
  async view(actor: ScopeActor, id: string) {
    const reader = tripReaderOf(actor);
    const trip = await this.prisma.trip.findFirst({
      where: { id, ...companyFilter(reader.companyId) },
      select: detailSelect,
    });
    if (!trip) throw new NotFoundException('Trip not found.');
    const activeBookings = reader.crew
      ? await this.prisma.booking.count({
          where: { tripId: id, status: { in: ACTIVE_BOOKINGS } },
        })
      : null;
    const base = card(trip, reader.crew);
    return {
      ...base,
      baseFare: formatDecimal(trip.baseFare),
      cancelledAt: trip.cancelledAt,
      cancellationReason: trip.cancellationReason,
      completedAt: trip.completedAt,
      createdAt: trip.createdAt,
      updatedAt: trip.updatedAt,
      bus: {
        ...base.bus,
        status: trip.bus.status,
        model: trip.bus.model.model,
        manufacturer: trip.bus.model.manufacturer,
        class: trip.bus.model.class,
        amenities: trip.bus.model.amenities,
      },
      route: {
        id: trip.route.id,
        distance: trip.route.distance,
        description: trip.route.description,
        price: formatDecimal(trip.route.price),
        estimatedDurationMinutes: trip.route.estimatedDurationMinutes,
        isActive: trip.route.isActive,
      },
      crew: reader.crew
        ? {
            driver: {
              id: trip.driver.id,
              name: personName(trip.driver.user),
              phone: trip.driver.user.phone,
              licenseNumber: trip.driver.licenseNumber,
              status: trip.driver.status,
            },
            conductor: trip.conductor
              ? {
                  id: trip.conductor.id,
                  name: personName(trip.conductor),
                  phone: trip.conductor.phone,
                  role: trip.conductor.role,
                }
              : null,
          }
        : null,
      activeBookings,
    };
  }

  /**
   * What the register and edit forms choose from, all of the admin's own
   * company: active routes, active buses with their current driver, and
   * enabled conductors and checkers.
   */
  async formOptions(companyId: string) {
    const [routes, buses, conductors] = await Promise.all([
      this.prisma.route.findMany({
        where: { companyId, isActive: true },
        select: {
          id: true,
          price: true,
          distance: true,
          estimatedDurationMinutes: true,
          originCity: { select: { id: true, cityName: true } },
          destinationCity: { select: { id: true, cityName: true } },
          originTerminal: { select: { id: true, name: true } },
          destinationTerminal: { select: { id: true, name: true } },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.bus.findMany({
        where: { companyId, status: DbBusStatus.active },
        select: {
          id: true,
          busNumber: true,
          plateNumber: true,
          status: true,
          seatLayout: true,
          model: {
            select: {
              model: true,
              manufacturer: true,
              class: true,
              amenities: true,
            },
          },
          driverBuses: {
            where: { isActive: true },
            orderBy: { assignedAt: 'desc' },
            take: 1,
            select: {
              driver: {
                select: {
                  id: true,
                  licenseNumber: true,
                  status: true,
                  user: {
                    select: { firstName: true, lastName: true, phone: true },
                  },
                },
              },
            },
          },
        },
        orderBy: [{ busNumber: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.user.findMany({
        where: {
          companyId,
          realm: 'TRANSPORT_COMPANY',
          role: { in: [...TRIP_CONDUCTOR_ROLES] },
          enabled: true,
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          phone: true,
          role: true,
        },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return {
      routes: routes.map((r) => ({
        id: r.id,
        fare: formatDecimal(r.price),
        distance: r.distance,
        durationMinutes: r.estimatedDurationMinutes,
        origin: {
          cityId: r.originCity.id,
          city: r.originCity.cityName,
          terminalId: r.originTerminal.id,
          terminal: r.originTerminal.name,
        },
        destination: {
          cityId: r.destinationCity.id,
          city: r.destinationCity.cityName,
          terminalId: r.destinationTerminal.id,
          terminal: r.destinationTerminal.name,
        },
      })),
      buses: buses.map((b) => {
        const driver = b.driverBuses[0]?.driver;
        return {
          id: b.id,
          busNumber: b.busNumber,
          plateNumber: b.plateNumber,
          status: b.status,
          seats: seatCount(b.seatLayout),
          model: b.model.model,
          manufacturer: b.model.manufacturer,
          class: b.model.class,
          amenities: b.model.amenities,
          driver: driver
            ? {
                id: driver.id,
                name: personName(driver.user),
                phone: driver.user.phone,
                licenseNumber: driver.licenseNumber,
                status: driver.status,
              }
            : null,
        };
      }),
      conductors: conductors.map((c) => ({
        id: c.id,
        name: personName(c),
        phone: c.phone,
        role: c.role,
      })),
    };
  }

  /**
   * Manage Trip (decisions 2026-12-27): the company admin sets an open trip's
   * live status before it arrives: scheduled, on time, or delayed by some
   * minutes, with an optional reason for passengers and sales desks. The
   * departure time itself does not move. A new or changed delay can be sent
   * by SMS to the bookers and passengers of active bookings.
   */
  async setLiveStatus(
    actor: ScopeActor & { userId?: string },
    tripId: string,
    dto: UpdateTripLiveStatusDto,
    now = new Date(),
  ) {
    const companyId = actor.companyId;
    if (!companyId)
      throw new ForbiddenException('Your account is not linked to a company.');
    const delayed = dto.status === TripStatus.DELAYED;
    if (delayed && dto.delayMinutes === undefined) {
      throw new BadRequestException(
        'A delayed trip needs its delay in minutes.',
      );
    }
    if (!delayed && dto.delayMinutes !== undefined) {
      throw new BadRequestException('Only a delayed trip has delay minutes.');
    }
    const reason = dto.reason
      ? dto.reason.slice(0, MAX_TRIP_REASON_LENGTH)
      : null;
    const delayMinutes = delayed ? dto.delayMinutes! : null;
    let outbox: OutboxItem[] = [];

    const result = await this.prisma.$transaction(async (tx) => {
      // As trip edits do: bookings (key share) wait for the change.
      await tx.$queryRaw`SELECT id FROM trips WHERE id = ${tripId}::uuid FOR UPDATE`;
      const trip = await tx.trip.findFirst({
        where: { id: tripId, companyId },
        select: {
          id: true,
          status: true,
          delayMinutes: true,
          delayReason: true,
          departureTime: true,
          arrivalTime: true,
          companyId: true,
          company: { select: { name: true } },
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
        },
      });
      if (!trip) throw new NotFoundException('Trip not found.');
      if (!OPEN_STATUSES.includes(trip.status)) {
        throw new ConflictException(
          'The trip is cancelled or completed; its status can no longer change.',
        );
      }
      const arrives =
        trip.arrivalTime.getTime() + (trip.delayMinutes ?? 0) * 60_000;
      if (arrives <= now.getTime()) {
        throw new ConflictException(
          'The trip has already arrived: mark it completed instead.',
        );
      }
      const from = trip.status as string as TripStatus;
      if (
        from === dto.status &&
        (trip.delayMinutes ?? null) === delayMinutes &&
        (trip.delayReason ?? null) === reason
      ) {
        throw new ConflictException('The trip already has this status.');
      }

      await tx.trip.update({
        where: { id: tripId },
        data: {
          status: dto.status as string as DbTripStatus,
          delayMinutes,
          delayReason: reason,
        },
      });

      const delayNews =
        delayed &&
        (from !== TripStatus.DELAYED || trip.delayMinutes !== delayMinutes);
      const notify = delayNews && dto.notifyPassengers !== false;
      const messages: { phone: string; message: string; bookingId: string }[] =
        [];
      if (notify) {
        const bookings = await tx.booking.findMany({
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
        const company = trip.company.name;
        const journey = `${trip.originCity.cityName} -> ${trip.destinationCity.cityName}`;
        const when = `departing ${formatDateTime(trip.departureTime)} is delayed by ${delayMinutes} min.`;
        const why = reason ? ` ${reason}` : '';
        for (const booking of bookings) {
          if (booking.contactPhone) {
            messages.push({
              bookingId: booking.id,
              phone: booking.contactPhone,
              message: `${company}: your trip ${journey} (booking ${booking.bookingReference}) ${when}${why}`,
            });
          }
          if (booking.status !== DbBookingStatus.confirmed) continue;
          for (const p of booking.passengers) {
            const own = p.passenger.phoneNumber?.trim();
            if (own && own !== booking.contactPhone) {
              messages.push({
                bookingId: booking.id,
                phone: own,
                message: `Dear ${p.passenger.fullName}. Your trip ${journey} with ${company} (ticket no. ${p.ticketNumber ?? '-'}, seat ${p.seatNumber}) ${when}${why}`,
              });
            }
          }
        }
        // F44: recorded with the change; sent after commit.
        outbox = await queueSms(
          tx,
          messages.map((m) => ({
            ...m,
            kind: 'schedule_change' as const,
            tripId,
          })),
        );
      }

      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'trip.status_changed',
        entityType: 'trip',
        entityId: tripId,
        companyId: trip.companyId,
        details: {
          from,
          to: dto.status,
          delayMinutes,
          ...(reason ? { reason } : {}),
          notified: messages.length,
        },
      });
      return {
        id: tripId,
        status: dto.status,
        delayMinutes,
        delayReason: reason,
        notified: messages.length,
      };
    }, TX_OPTIONS);

    if (outbox.length > 0) {
      void deliverQueued(this.prisma, outbox).then((sent) => {
        if (sent < outbox.length) {
          this.logger.error(
            `Delay SMS failed for trip ${tripId}; it will be retried`,
          );
        }
      });
    }
    return result;
  }
}
