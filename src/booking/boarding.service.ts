import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import Redis from 'ioredis';
import { Prisma } from 'src/generated/prisma/client';
import {
  BookingStatus as DbBookingStatus,
  TripStatus as DbTripStatus,
} from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.provider';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { OutboxItem, deliverQueued } from 'src/notification/outbox';
import { createRatingPrompts } from 'src/rating/rating-prompts';
import { recordAudit } from 'src/audit/audit-log';
import {
  ETHIOPIAN_UTC_OFFSET,
  ethiopianDayFrom,
  ethiopianDayOf,
  ethiopianDayRange,
} from 'src/common/ethiopian-time';
import { staffAssignment } from 'src/user/staff-assignment';

/** A credential stops working two hours after the scheduled departure (BV). */
export const CREDENTIAL_VALID_AFTER_DEPARTURE_MS = 2 * 3_600_000;

/**
 * Failed credential lookups by one crew member on one trip (F30): this many
 * within the window lock that crew member's lookups on the trip for the lock
 * time (429). Six digits per trip are a small space; this keeps guessing slow.
 */
export const BOARDING_MAX_FAILURES = 10;
export const BOARDING_FAILURE_WINDOW_S = 900;
export const BOARDING_LOCK_S = 900;
export const BOARDING_LOCKED =
  'Too many unknown tickets. Please wait before trying again.';

/** The driver app's schedule: one request covers at most this many days. */
export const SCHEDULE_MAX_DAYS = 31;
/** A crew member never has this many trips in a month; a safety cap. */
const SCHEDULE_MAX_TRIPS = 200;

const TRIP_NOT_FOUND = 'Trip not found.';
const TICKET_NOT_FOUND = 'No ticket of this trip matches.';
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

const OPEN_TRIP_STATUSES: DbTripStatus[] = [
  DbTripStatus.scheduled,
  DbTripStatus.on_time,
  DbTripStatus.delayed,
];
const CREW_ROLES: string[] = [ROLE.DRIVER, ROLE.CONDUCTOR, ROLE.CHECKER];
const CONDUCTOR_ROLES = [ROLE.CONDUCTOR, ROLE.CHECKER] as const;

export type CrewActor = {
  userId?: string;
  role?: string;
  realm?: string;
  companyId?: string | null;
};

export type Credential = { qrToken?: string; ticketNumber?: string };

const crewTripSelect = {
  id: true,
  companyId: true,
  status: true,
  departureTime: true,
  arrivalTime: true,
  totalSeats: true,
  conductorId: true,
  departedAt: true,
  completedAt: true,
  driver: { select: { userId: true } },
  conductor: { select: { firstName: true, lastName: true } },
  company: { select: { name: true } },
  bus: {
    select: {
      plateNumber: true,
      busNumber: true,
      model: { select: { manufacturer: true, model: true } },
    },
  },
  originCity: { select: { cityName: true } },
  destinationCity: { select: { cityName: true } },
  originTerminal: { select: { name: true } },
  destinationTerminal: { select: { name: true } },
} satisfies Prisma.TripSelect;
type CrewTrip = Prisma.TripGetPayload<{ select: typeof crewTripSelect }>;

const seatSelect = {
  id: true,
  bookingId: true,
  tripId: true,
  seatNumber: true,
  ticketNumber: true,
  isBoarded: true,
  boardedAt: true,
  cancelledAt: true,
  passenger: { select: { fullName: true, phoneNumber: true } },
  booking: {
    select: {
      status: true,
      bookingType: true,
      contactName: true,
      bookingReference: true,
    },
  },
} satisfies Prisma.BookingPassengerSelect;
type Seat = Prisma.BookingPassengerGetPayload<{ select: typeof seatSelect }>;

const bySeat = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });

/** Only the last two digits of a ticket number, for lists (user decision). */
export function maskTicketNumber(ticketNumber: string | null): string | null {
  return ticketNumber ? `••••${ticketNumber.slice(-2)}` : null;
}

function tripSummary(trip: CrewTrip) {
  return {
    id: trip.id,
    company: trip.company.name,
    origin: trip.originCity.cityName,
    destination: trip.destinationCity.cityName,
    departureTime: trip.departureTime,
    arrivalTime: trip.arrivalTime,
    status: trip.status,
    plateNumber: trip.bus.plateNumber,
    busNumber: trip.bus.busNumber,
    // Driver app (2026-12-31): the card's coach, terminals, seats and crew.
    busModel: `${trip.bus.model.manufacturer} ${trip.bus.model.model}`.trim(),
    originTerminal: trip.originTerminal.name,
    destinationTerminal: trip.destinationTerminal.name,
    totalSeats: trip.totalSeats,
    conductorName: trip.conductor
      ? `${trip.conductor.firstName} ${trip.conductor.lastName}`.trim()
      : null,
    departedAt: trip.departedAt,
  };
}

/** Paid seats still held: the manifest's passengers. */
const PAID_SEAT: Prisma.BookingPassengerWhereInput = {
  cancelledAt: null,
  booking: {
    status: { in: [DbBookingStatus.confirmed, DbBookingStatus.completed] },
  },
};

/** The first instant of this calendar month in Ethiopian time (UTC+3). */
function ethiopianMonthStart(now: Date): Date {
  return new Date(
    `${ethiopianDayOf(now).slice(0, 7)}-01T00:00:00.000${ETHIOPIAN_UTC_OFFSET}`,
  );
}

/**
 * Boarding (audit F30, user decisions): the trip's assigned driver and
 * conductor, and the company's admins, see the manifest, verify a passenger
 * by QR token or ticket number, board them, and mark the trip completed.
 */
@Injectable()
export class BoardingService {
  private readonly logger = new Logger(BoardingService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /** Open trips the crew member is assigned to, soonest first. */
  async listCrewTrips(
    actor: CrewActor,
    options: { page?: number; limit?: number },
  ) {
    const page = options.page ?? 1;
    const limit = options.limit ?? 100;
    const where: Prisma.TripWhereInput = {
      companyId: actor.companyId ?? '',
      status: { in: OPEN_TRIP_STATUSES },
      OR: [
        { driver: { userId: actor.userId ?? '' } },
        { conductorId: actor.userId ?? '' },
      ],
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.trip.findMany({
        where,
        select: crewTripSelect,
        orderBy: [{ departureTime: 'asc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.trip.count({ where }),
    ]);
    // Driver app (2026-12-31): paid seats and boarded seats of each trip.
    const tripIds = rows.map((t) => t.id);
    const [paid, boarded] = tripIds.length
      ? await Promise.all([
          this.prisma.bookingPassenger.groupBy({
            by: ['tripId'],
            where: { ...PAID_SEAT, tripId: { in: tripIds } },
            _count: { _all: true },
          }),
          this.prisma.bookingPassenger.groupBy({
            by: ['tripId'],
            where: { ...PAID_SEAT, tripId: { in: tripIds }, isBoarded: true },
            _count: { _all: true },
          }),
        ])
      : [[], []];
    const countOf = (groups: typeof paid, id: string) =>
      groups.find((g) => g.tripId === id)?._count._all ?? 0;
    return buildPaginatedResponse(
      rows.map((trip) => ({
        ...tripSummary(trip),
        passengers: countOf(paid, trip.id),
        boarded: countOf(boarded, trip.id),
      })),
      totalItems,
      page,
      limit,
    );
  }

  /**
   * The driver app's schedule (decisions 2026-12-31): the crew member's trips
   * of every status departing on Ethiopian days `from`..`to` (at most 31),
   * with paid and boarded seats, soonest first.
   */
  async schedule(actor: CrewActor, from: string, to: string) {
    const fromDay = ethiopianDayFrom(from);
    const toDay = ethiopianDayFrom(to);
    if (!fromDay || !toDay || fromDay !== from || toDay !== to) {
      throw new BadRequestException(
        'Give from and to as real dates (YYYY-MM-DD).',
      );
    }
    const range = ethiopianDayRange(fromDay, toDay);
    const days = (range.lte.getTime() + 1 - range.gte.getTime()) / 86_400_000;
    if (days < 1 || days > SCHEDULE_MAX_DAYS) {
      throw new BadRequestException(
        `The schedule covers 1 to ${SCHEDULE_MAX_DAYS} days, from before to.`,
      );
    }
    const rows = await this.prisma.trip.findMany({
      where: {
        companyId: actor.companyId ?? '',
        departureTime: range,
        OR: [
          { driver: { userId: actor.userId ?? '' } },
          { conductorId: actor.userId ?? '' },
        ],
      },
      select: crewTripSelect,
      orderBy: [{ departureTime: 'asc' }, { id: 'asc' }],
      take: SCHEDULE_MAX_TRIPS,
    });
    const tripIds = rows.map((t) => t.id);
    const [paid, boarded] = tripIds.length
      ? await Promise.all([
          this.prisma.bookingPassenger.groupBy({
            by: ['tripId'],
            where: { ...PAID_SEAT, tripId: { in: tripIds } },
            _count: { _all: true },
          }),
          this.prisma.bookingPassenger.groupBy({
            by: ['tripId'],
            where: { ...PAID_SEAT, tripId: { in: tripIds }, isBoarded: true },
            _count: { _all: true },
          }),
        ])
      : [[], []];
    const countOf = (groups: typeof paid, id: string) =>
      groups.find((g) => g.tripId === id)?._count._all ?? 0;
    return {
      from: fromDay,
      to: toDay,
      data: rows.map((trip) => ({
        ...tripSummary(trip),
        completedAt: trip.completedAt,
        passengers: countOf(paid, trip.id),
        boarded: countOf(boarded, trip.id),
      })),
    };
  }

  /**
   * The driver app's dashboard (decisions 2026-12-31): the crew member's
   * completed trips and boarded passengers, in total and this month (Ethiopian
   * calendar month boundaries, UTC+3), and a driver's duty status as the
   * company set it (read-only here).
   */
  async dashboard(actor: CrewActor, now = new Date()) {
    const mine: Prisma.TripWhereInput = {
      companyId: actor.companyId ?? '',
      status: DbTripStatus.completed,
      OR: [
        { driver: { userId: actor.userId ?? '' } },
        { conductorId: actor.userId ?? '' },
      ],
    };
    const monthStart = ethiopianMonthStart(now);
    const thisMonth: Prisma.TripWhereInput = {
      ...mine,
      completedAt: { gte: monthStart },
    };
    const boardedOn = (trip: Prisma.TripWhereInput) =>
      this.prisma.bookingPassenger.count({
        where: { ...PAID_SEAT, isBoarded: true, trip },
      });
    const [
      totalTrips,
      tripsThisMonth,
      passengersServed,
      passengersThisMonth,
      driver,
      assignment,
    ] = await Promise.all([
      this.prisma.trip.count({ where: mine }),
      this.prisma.trip.count({ where: thisMonth }),
      boardedOn(mine),
      boardedOn(thisMonth),
      actor.role === (ROLE.DRIVER as string)
        ? this.prisma.driver.findUnique({
            where: { userId: actor.userId ?? '' },
            select: { status: true },
          })
        : Promise.resolve(null),
      // The same bus /auth/me shows: a driver's assigned bus, a conductor's next trip's.
      staffAssignment(
        this.prisma,
        { id: actor.userId ?? '', role: actor.role ?? '' },
        now,
      ),
    ]);
    const bus = assignment.assignedBus;
    return {
      assignedBus: bus
        ? { busNumber: bus.busNumber, plateNumber: bus.plateNumber }
        : null,
      totalTrips,
      tripsThisMonth,
      passengersServed,
      passengersThisMonth,
      dutyStatus: driver?.status ?? null,
    };
  }

  /**
   * "Start departure" (decisions 2026-12-31): records when the open trip
   * actually left, once. The crew must do this before marking it arrived.
   */
  async departTrip(actor: CrewActor, tripId: string) {
    const trip = await this.findCrewTrip(actor, tripId);
    if (!OPEN_TRIP_STATUSES.includes(trip.status)) {
      throw new ConflictException(
        trip.status === DbTripStatus.completed
          ? 'The trip is already completed.'
          : 'The trip was cancelled.',
      );
    }
    if (trip.departedAt) {
      throw new ConflictException('The trip has already departed.');
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.trip.updateMany({
        where: {
          id: tripId,
          status: { in: OPEN_TRIP_STATUSES },
          departedAt: null,
        },
        data: { departedAt: now, departedById: actor.userId ?? null },
      });
      if (updated.count !== 1) {
        throw new ConflictException('The trip has already departed.');
      }
      await recordAudit(tx, {
        actor,
        action: 'trip.departed',
        entityType: 'trip',
        entityId: tripId,
        companyId: trip.companyId,
        details: {
          minutesAfterSchedule: Math.round(
            (now.getTime() - trip.departureTime.getTime()) / 60_000,
          ),
        },
      });
    });
    return { tripId, departedAt: now };
  }

  /**
   * The paid seats of the trip: name, phone, booking reference, seat, booking
   * type, booker of a proxy booking, the ticket number's last two digits and
   * the boarding state.
   */
  async getManifest(
    actor: CrewActor,
    tripId: string,
    options: { page?: number; limit?: number },
  ) {
    const trip = await this.findCrewTrip(actor, tripId);
    const page = options.page ?? 1;
    const limit = options.limit ?? 100;
    const where: Prisma.BookingPassengerWhereInput = {
      tripId,
      cancelledAt: null,
      booking: {
        status: { in: [DbBookingStatus.confirmed, DbBookingStatus.completed] },
      },
    };
    const [rows, totalItems, boarded] = await Promise.all([
      this.prisma.bookingPassenger.findMany({
        where,
        select: seatSelect,
        orderBy: [{ seatNumber: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.bookingPassenger.count({ where }),
      this.prisma.bookingPassenger.count({
        where: { ...where, isBoarded: true },
      }),
    ]);

    // Seat numbers are strings: sort them as numbers, then page.
    const sorted = rows.sort((a, b) => bySeat(a.seatNumber, b.seatNumber));
    const { skip, take } = toSkipTake(page, limit);
    return {
      trip: tripSummary(trip),
      passengers: totalItems,
      boarded,
      ...buildPaginatedResponse(
        sorted.slice(skip, skip + take).map((seat) => ({
          seat: seat.seatNumber,
          passengerName: seat.passenger.fullName,
          // Driver app (user decision 2026-12-31): the full phone, to call a
          // late passenger, and the booking reference, for search.
          phone: seat.passenger.phoneNumber,
          bookingReference: seat.booking.bookingReference,
          bookingType: seat.booking.bookingType,
          bookedBy: this.bookedBy(seat),
          ticketNumber: maskTicketNumber(seat.ticketNumber),
          boarded: seat.isBoarded,
          boardedAt: seat.boardedAt,
        })),
        totalItems,
        page,
        limit,
      ),
    };
  }

  /**
   * Looks a credential up without boarding: the passenger, the seat, the trip
   * and whether the passenger can board now (and why not).
   */
  async verify(actor: CrewActor, tripId: string, credential: Credential) {
    const trip = await this.findCrewTrip(actor, tripId);
    const seat = await this.findSeat(actor, trip, credential);
    const problem = this.boardingProblem(trip, seat);
    return {
      ...this.seatDetails(trip, seat),
      canBoard: problem === null,
      reason: problem,
    };
  }

  /** Boards the passenger the credential names: once, and only while valid. */
  async board(actor: CrewActor, tripId: string, credential: Credential) {
    const trip = await this.findCrewTrip(actor, tripId);
    const found = await this.findSeat(actor, trip, credential);

    const boarded = await this.prisma.$transaction(async (tx) => {
      // The booking lock orders boarding after a cancellation of the same
      // booking (F29 takes the same lock), so a seat is never both.
      await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${found.bookingId}::uuid FOR UPDATE`;
      const [seat, current] = await Promise.all([
        tx.bookingPassenger.findUniqueOrThrow({
          where: { id: found.id },
          select: seatSelect,
        }),
        tx.trip.findUniqueOrThrow({
          where: { id: trip.id },
          select: crewTripSelect,
        }),
      ]);
      const problem = this.boardingProblem(current, seat);
      if (problem) throw new ConflictException(problem);

      const now = new Date();
      const updated = await tx.bookingPassenger.updateMany({
        where: { id: seat.id, isBoarded: false, cancelledAt: null },
        data: {
          isBoarded: true,
          boardedAt: now,
          boardedById: actor.userId ?? null,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('This passenger has already boarded.');
      }
      await recordAudit(tx, {
        actor,
        action: 'passenger.boarded',
        entityType: 'booking',
        entityId: found.bookingId,
        companyId: trip.companyId,
        details: {
          bookingPassengerId: seat.id,
          tripId: trip.id,
          method: credential.qrToken ? 'qr' : 'ticket_number',
        },
      });
      return { ...seat, isBoarded: true, boardedAt: now };
    }, TX_OPTIONS);

    return this.seatDetails(trip, boarded);
  }

  /**
   * Marks the trip completed, after its departure (user decision): its
   * confirmed bookings become completed and unused credentials stop working.
   * Each boarded passenger gets one rating prompt by SMS (F45).
   */
  async completeTrip(actor: CrewActor, tripId: string) {
    const trip = await this.findCrewTrip(actor, tripId);
    if (!OPEN_TRIP_STATUSES.includes(trip.status)) {
      throw new ConflictException(
        trip.status === DbTripStatus.completed
          ? 'The trip is already completed.'
          : 'The trip was cancelled.',
      );
    }
    if (trip.departureTime.getTime() > Date.now()) {
      throw new ConflictException('The trip has not departed yet.');
    }
    // Decision 2026-12-31: the crew starts the departure first; a company
    // admin may still complete the trip from the web portal without it.
    if (
      actor.role !== (ROLE.COMPANY_ADMIN as string) &&
      trip.departedAt === null
    ) {
      throw new ConflictException(
        'Start the departure before marking the trip arrived.',
      );
    }

    let outbox: OutboxItem[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      // Bookings first, then the trip: the same order as boarding and
      // cancellation (booking, then trip), so they cannot deadlock.
      const bookings = await tx.booking.updateMany({
        where: { tripId, status: DbBookingStatus.confirmed },
        data: { status: DbBookingStatus.completed },
      });
      const now = new Date();
      const updated = await tx.trip.updateMany({
        where: { id: tripId, status: { in: OPEN_TRIP_STATUSES } },
        data: {
          status: DbTripStatus.completed,
          completedAt: now,
          completedById: actor.userId ?? null,
        },
      });
      if (updated.count !== 1) {
        throw new ConflictException('The trip is already completed.');
      }
      const seats: Prisma.BookingPassengerWhereInput = {
        tripId,
        cancelledAt: null,
        booking: { status: DbBookingStatus.completed },
      };
      const [boarded, notBoarded] = await Promise.all([
        tx.bookingPassenger.count({ where: { ...seats, isBoarded: true } }),
        tx.bookingPassenger.count({ where: { ...seats, isBoarded: false } }),
      ]);
      // F45: a rating prompt to each boarded passenger, sent after commit.
      outbox = await createRatingPrompts(tx, trip, now);
      await recordAudit(tx, {
        actor,
        action: 'trip.completed',
        entityType: 'trip',
        entityId: tripId,
        companyId: trip.companyId,
        details: { bookingsCompleted: bookings.count, boarded, notBoarded },
      });
      return {
        tripId,
        status: DbTripStatus.completed,
        completedAt: now,
        bookingsCompleted: bookings.count,
        boarded,
        notBoarded,
        ratingPrompts: outbox.length,
      };
    }, TX_OPTIONS);

    void deliverQueued(this.prisma, outbox).then((sent) => {
      if (sent < outbox.length) {
        this.logger.error(
          `Rating prompt SMS failed for trip ${tripId}; it will be retried`,
        );
      }
    });
    return result;
  }

  /**
   * The company admin assigns a conductor (a CONDUCTOR or CHECKER of the
   * company) to an open trip, or removes the assignment with null.
   */
  async assignConductor(
    actor: CrewActor,
    tripId: string,
    conductorId: string | null,
  ) {
    const trip = await this.prisma.trip.findFirst({
      where: { id: tripId, companyId: actor.companyId ?? '' },
      select: { id: true, status: true },
    });
    if (!trip) throw new NotFoundException(TRIP_NOT_FOUND);
    if (!OPEN_TRIP_STATUSES.includes(trip.status)) {
      throw new ConflictException(
        'The trip is cancelled or completed; its crew can no longer change.',
      );
    }

    let conductor: { id: string; firstName: string; lastName: string } | null =
      null;
    if (conductorId) {
      conductor = await this.prisma.user.findFirst({
        where: {
          id: conductorId,
          companyId: actor.companyId ?? '',
          realm: REALM.TRANSPORT_COMPANY,
          role: { in: [...CONDUCTOR_ROLES] },
          enabled: true,
        },
        select: { id: true, firstName: true, lastName: true },
      });
      if (!conductor) {
        throw new BadRequestException(
          'The conductor must be an enabled conductor or checker of your company.',
        );
      }
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.trip.update({
        where: { id: tripId },
        data: { conductorId: conductor?.id ?? null },
      });
      await recordAudit(tx, {
        actor,
        action: 'trip.conductor_assigned',
        entityType: 'trip',
        entityId: tripId,
        companyId: actor.companyId,
        details: { conductorId: conductor?.id ?? null },
      });
    });
    return {
      tripId,
      conductor: conductor
        ? {
            id: conductor.id,
            name: `${conductor.firstName} ${conductor.lastName}`.trim(),
          }
        : null,
    };
  }

  /**
   * The trip, if the actor may work on it: a company admin of its company, or
   * its assigned driver or conductor. Anything else is the same 404.
   */
  private async findCrewTrip(
    actor: CrewActor,
    tripId: string,
  ): Promise<CrewTrip> {
    const trip = await this.prisma.trip.findUnique({
      where: { id: tripId },
      select: crewTripSelect,
    });
    const sameCompany =
      actor.realm === (REALM.TRANSPORT_COMPANY as string) &&
      !!actor.companyId &&
      trip?.companyId === actor.companyId;
    const isAdmin = actor.role === (ROLE.COMPANY_ADMIN as string);
    const isCrew =
      CREW_ROLES.includes(actor.role ?? '') &&
      !!actor.userId &&
      (trip?.driver.userId === actor.userId ||
        trip?.conductorId === actor.userId);
    if (!trip || !sameCompany || !(isAdmin || isCrew)) {
      throw new NotFoundException(TRIP_NOT_FOUND);
    }
    return trip;
  }

  /**
   * The seat the credential names on this trip. Unknown credentials count
   * towards the crew member's lock on the trip.
   */
  private async findSeat(
    actor: CrewActor,
    trip: CrewTrip,
    credential: Credential,
  ): Promise<Seat> {
    const qrToken = credential.qrToken?.toLowerCase();
    const { ticketNumber } = credential;
    if ((qrToken === undefined) === (ticketNumber === undefined)) {
      throw new BadRequestException(
        'Give either qrToken or ticketNumber, not both.',
      );
    }

    const subject = `${actor.userId ?? '-'}:${trip.id}`;
    if (await this.redis.get(`boarding:lock:${subject}`)) {
      throw new HttpException(BOARDING_LOCKED, HttpStatus.TOO_MANY_REQUESTS);
    }

    const seat = qrToken
      ? await this.prisma.bookingPassenger.findUnique({
          where: { boardingToken: qrToken },
          select: seatSelect,
        })
      : await this.prisma.bookingPassenger.findFirst({
          where: { tripId: trip.id, ticketNumber },
          select: seatSelect,
        });

    if (!seat) {
      await this.countFailure(subject);
      throw new NotFoundException(TICKET_NOT_FOUND);
    }
    if (seat.tripId !== trip.id) {
      // A real QR token of another trip: the passenger is at the wrong bus.
      throw new ConflictException('This ticket is for another trip.');
    }
    return seat;
  }

  private async countFailure(subject: string) {
    const key = `boarding:failures:${subject}`;
    const failures = await this.redis.incr(key);
    if (failures === 1) {
      await this.redis.expire(key, BOARDING_FAILURE_WINDOW_S);
    }
    if (failures >= BOARDING_MAX_FAILURES) {
      await this.redis.set(
        `boarding:lock:${subject}`,
        '1',
        'EX',
        BOARDING_LOCK_S,
      );
      await this.redis.del(key);
      throw new HttpException(BOARDING_LOCKED, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  /** Why the passenger cannot board now, or null if they can. */
  private boardingProblem(trip: CrewTrip, seat: Seat): string | null {
    if (trip.status === DbTripStatus.cancelled)
      return 'The trip was cancelled.';
    if (trip.status === DbTripStatus.completed) {
      return 'The trip is completed; the ticket is no longer valid.';
    }
    if (seat.cancelledAt || seat.booking.status !== DbBookingStatus.confirmed) {
      return 'This ticket is not valid: the booking is not paid or was cancelled.';
    }
    if (seat.isBoarded) {
      return `This passenger already boarded at ${seat.boardedAt?.toISOString() ?? 'an earlier time'}.`;
    }
    if (
      Date.now() >
      trip.departureTime.getTime() + CREDENTIAL_VALID_AFTER_DEPARTURE_MS
    ) {
      return 'The ticket expired two hours after departure.';
    }
    return null;
  }

  private bookedBy(seat: Seat): string | null {
    return seat.booking.bookingType === 'proxy'
      ? seat.booking.contactName
      : null;
  }

  private seatDetails(trip: CrewTrip, seat: Seat) {
    return {
      seat: seat.seatNumber,
      passengerName: seat.passenger.fullName,
      // Driver app (user decision 2026-12-31): as on the manifest.
      phone: seat.passenger.phoneNumber,
      bookingReference: seat.booking.bookingReference,
      bookingType: seat.booking.bookingType,
      bookedBy: this.bookedBy(seat),
      boarded: seat.isBoarded,
      boardedAt: seat.boardedAt,
      trip: tripSummary(trip),
    };
  }
}
