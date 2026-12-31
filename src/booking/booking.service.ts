import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { REALM } from 'src/enums/realm.enum';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { randomUUID } from 'crypto';
import {
  CreateBookingDTO,
  MAX_SEATS_PER_BOOKING,
} from 'src/dto/create-booking.dto';
import { BookingStatus } from 'src/enums/booking-status.enum';
import { BookingType } from 'src/enums/booking-type.enum';
import { TripSeatStatus } from 'src/enums/trip-seat-status.enum';
import { TripStatus } from 'src/enums/trip-status.enum';
import { Prisma } from 'src/generated/prisma/client';
import {
  BookingStatus as DbBookingStatus,
  BookingType as DbBookingType,
  CompanyStatus as DbCompanyStatus,
  PaymentChannel as DbPaymentChannel,
  PaymentMethod as DbPaymentMethod,
  PaymentStatus as DbPaymentStatus,
  Realm,
  Role,
  TripStatus as DbTripStatus,
} from 'src/generated/prisma/enums';
import {
  normalizeEthiopianPhone,
  phoneSpellings,
} from 'src/common/ethiopian-phone';
import {
  ETHIOPIAN_UTC_OFFSET,
  ethiopianDayFrom,
  ethiopianDayRange,
} from 'src/common/ethiopian-time';
import { SearchTripsQueryDto } from 'src/dto/trip-search.dto';
import { companyRatings } from 'src/rating/company-ratings';
import { PrismaService } from 'src/prisma/prisma.service';
import { formatDecimal } from 'src/prisma/decimal';
import {
  busPublicSelect,
  citySelect,
  companyPublicSelect,
  terminalSelect,
  toCityResponse,
} from 'src/prisma/selects';
import { toTierResponse } from 'src/cancellation-policy/cancellation-policy.service';
import { LockedSeat, SeatInventoryService, Tx } from './seat-inventory.service';
import { drawTicketNumber, pickTicketNumbers } from './ticket-number';
import { activeQrToken, drawBoardingToken } from './boarding-token';
import { enabledGatewayFee } from 'src/gateway-fee/gateway-fee-rate';
import {
  ServiceFee,
  bookingAmounts,
  gatewayCharge,
  seatAmounts,
  seatCommission,
  type CommissionSetting,
} from './booking-amounts';
import {
  BOOKING_REFERENCE_PATTERN,
  drawBookingReference,
} from './booking-reference';
import { BookingLookupLimiter } from './lookup-limiter';
import { SavedPassengersService } from './saved-passengers.service';
import { OutboxItem, deliverQueued, queueSms } from 'src/notification/outbox';
import { MyBookingsQueryDto } from 'src/dto/saved-passenger.dto';
import { StarPayClient, StarPayCreateOrderResponse } from './starpay.client';
import {
  ChapaClient,
  ChapaHostedPayment,
  ChapaVerification,
  chapaErrorDetail,
  chapaSecretKey,
} from './chapa.client';
import {
  assertNoPassengerOverlap,
  passengerIdentities,
} from './passenger-overlap';
import { recordAudit } from 'src/audit/audit-log';
import { ROLE } from 'src/enums/role.enum';

/**
 * The gateway online payments go through (user decision 2026-12-28): Chapa
 * while StarPay has the server blocked. PAYMENT_GATEWAY=chapa selects it;
 * anything else, or unset, keeps StarPay.
 */
export type PaymentGateway = 'starpay' | 'chapa';

export function paymentGateway(): PaymentGateway {
  return process.env.PAYMENT_GATEWAY?.trim().toLowerCase() === 'chapa'
    ? 'chapa'
    : 'starpay';
}

/** The gateway a payment row was made through (paymentMetadata.gateway). */
export function gatewayOf(metadata: unknown): PaymentGateway | 'cash' | null {
  const value = (metadata as { gateway?: unknown } | null)?.gateway;
  return value === 'starpay' || value === 'chapa' || value === 'cash'
    ? value
    : null;
}

/** At most one Chapa verification per booking this often, for polls. */
export const CHAPA_POLL_INTERVAL_MS = 5_000;

/** What asking Chapa about a booking did. */
export type ChapaOutcome = PaymentCallbackOutcome | 'pending';

/** Chapa statuses that end a payment without money taken. */
const CHAPA_FAILED = new Set(['FAILED', 'CANCELLED', 'BLOCKED']);

/**
 * What Chapa's verify answer means for a booking: paid only when Chapa says
 * SUCCESS for this booking's reference, in ETB, for exactly its amount;
 * a SUCCESS that does not match goes to manual review.
 */
export function chapaResult(
  verification: ChapaVerification,
  expected: { bookingReference: string; amountCents: number },
):
  | { kind: 'paid' }
  | { kind: 'failed' }
  | { kind: 'pending' }
  | { kind: 'review'; reason: string } {
  if (verification.status === 'SUCCESS') {
    if (
      verification.merchantReference &&
      verification.merchantReference !== expected.bookingReference
    ) {
      return {
        kind: 'review',
        reason: `Chapa reported a payment for ${verification.merchantReference}`,
      };
    }
    if (verification.currency !== 'ETB') {
      return {
        kind: 'review',
        reason: `Chapa payment in ${verification.currency ?? 'an unknown currency'}`,
      };
    }
    // Chapa's amount includes its service fee when the customer pays it, so
    // our total is the amount with or without that fee.
    const fee = verification.serviceFee ?? 0;
    if (
      verification.amount === null ||
      (verification.amount !== expected.amountCents &&
        verification.amount - fee !== expected.amountCents)
    ) {
      return {
        kind: 'review',
        reason: `Chapa payment of ${verification.amount ?? '?'} cents (fee ${fee}); ${expected.amountCents} expected`,
      };
    }
    return { kind: 'paid' };
  }
  if (CHAPA_FAILED.has(verification.status)) return { kind: 'failed' };
  return { kind: 'pending' };
}

/**
 * Chapa's service fee (cents) in ETB for payments.gatewayFee. None, not
 * positive, or too large for the decimal(10,2) column: undefined, so a strange
 * answer never stops the confirmation.
 */
export function chapaServiceFee(
  cents: number | null | undefined,
): Prisma.Decimal | undefined {
  if (typeof cents !== 'number' || !Number.isFinite(cents) || cents <= 0) {
    return undefined;
  }
  const fee = new Prisma.Decimal(cents)
    .div(100)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
  return fee.isZero() || fee.greaterThan('99999999.99') ? undefined : fee;
}

/** The setting that holds each gateway's return address. */
const RETURN_URL_SETTING: Record<PaymentGateway, string> = {
  starpay: 'STARPAY_REDIRECT_URL',
  chapa: 'CHAPA_RETURN_URL',
};

/**
 * Where the gateway sends the passenger after payment (F08): the gateway's
 * return-address setting, set per environment. Null when missing or not an
 * http(s) URL.
 */
function paymentReturnUrl(gateway: PaymentGateway): string | null {
  const value = process.env[RETURN_URL_SETTING[gateway]]?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Where StarPay sends this booking's passenger back (F25): the configured URL
 * with the booking id, so the return page can look the booking up.
 */
export function returnUrlFor(redirectUrl: string, bookingId: string): string {
  const url = new URL(redirectUrl);
  url.searchParams.set('bookingId', bookingId);
  return url.toString();
}

/**
 * Maximum expired bookings released per call, so one page view stays fast; the
 * scheduler (HoldExpiryScheduler) calls again while batches are full.
 */
export const EXPIRY_BATCH_SIZE = 100;

/**
 * Interactive transaction limits. Prisma's defaults (2 s to get a connection,
 * 5 s in total) are shorter than a row-lock wait under load; TypeORM had none.
 */
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

export type PaymentCallbackOutcome =
  | 'confirmed'
  | 'already_confirmed'
  | 'payment_failed'
  | 'ignored'
  | 'review_required'
  | 'unmatched';

type PendingNotification = { phone: string; message: string };

/** The signed-in user making a booking, from the access token (F28). */
export type BookingActor = { userId?: string; realm?: string };

/**
 * A counter sale by company sales staff (F31, user decisions): the customer is
 * the contact (booker and payer) and pays by StarPay, which pushes a USSD
 * prompt to the customer's phone, or in cash, which confirms at once.
 */
export type SalesContext = {
  salesUserId: string;
  companyId: string;
  payment: 'starpay' | 'cash';
};

/**
 * A booking paid online: the gateway's order reply plus our booking (F25).
 * For Chapa the reply takes StarPay's shape (`data.payment_url`,
 * `data.order_id`), so the apps read both the same way.
 */
export type OnlineBookingResult = StarPayCreateOrderResponse & {
  gateway: PaymentGateway;
  booking: {
    id: string;
    bookingReference: string;
    status: BookingStatus;
    expiresAt: Date;
    totalAmount: string;
  };
};

/** A cash sale, confirmed at the counter (F31). */
export type CashSaleResult = {
  booking: {
    id: string;
    bookingReference: string;
    status: BookingStatus;
    totalAmount: string;
    payment: 'cash';
  };
};

/**
 * Why a trip cannot be booked now (audit F34, user decisions), or null: it is
 * cancelled or completed, it has departed (booking is open until departure,
 * online and at the counter), or its company is not ACTIVE. Subscription dates
 * are not checked until Q13 is decided.
 */
export function tripBookingProblem(
  trip: { status: string; departureTime: Date; companyStatus: string },
  now: Date = new Date(),
): string | null {
  if (
    trip.status === (TripStatus.CANCELLED as string) ||
    trip.status === (TripStatus.COMPLETED as string)
  ) {
    return 'This trip is no longer available for booking';
  }
  if (trip.departureTime.getTime() <= now.getTime()) {
    return 'This trip has already departed.';
  }
  if (trip.companyStatus !== (DbCompanyStatus.ACTIVE as string)) {
    return 'This company is not taking bookings right now.';
  }
  return null;
}

/** The trips search shows (F34): open, not departed, of an ACTIVE company. */
export function bookableTripsWhere(now: Date): Prisma.TripWhereInput {
  return {
    status: { notIn: [DbTripStatus.cancelled, DbTripStatus.completed] },
    departureTime: { gt: now },
    company: { status: DbCompanyStatus.ACTIVE },
  };
}

/** Realms that book as a signed-in passenger; anyone else books as a guest. */
const PASSENGER_REALMS: string[] = [REALM.PASSANGER, REALM.PROXY_BOOKER];

const SESSION_INVALID = 'Your session is no longer valid. Please log in again.';

/** The part of StarPay's create-order response this service reads. */
type BookingTransitionFields = {
  paymentTime?: Date;
  cancellationTime?: Date;
  cancellationReason?: string;
};

/** How a pending payment row ends when its booking's hold is released (F26). */
export type ClosedPaymentStatus =
  | typeof DbPaymentStatus.failed
  | typeof DbPaymentStatus.cancelled
  | typeof DbPaymentStatus.expired;

/** A booking as read under a row lock. */
export type LockedBooking = {
  id: string;
  status: BookingStatus;
  tripId: string;
};

const dbBookingStatus = (status: BookingStatus) =>
  status as string as DbBookingStatus;

/**
 * Trip relations shown to passengers (search and trip page). Audit F13: no
 * driver, the company's public profile only, the bus without its plate.
 */
const tripPublicInclude = {
  company: { select: companyPublicSelect },
  bus: { select: busPublicSelect },
  originCity: { select: citySelect },
  destinationCity: { select: citySelect },
  originTerminal: { select: terminalSelect },
  destinationTerminal: { select: terminalSelect },
} satisfies Prisma.TripInclude;

/** Trip columns kept out of public responses (F13). */
const tripPublicOmit = { driverId: true } satisfies Prisma.TripOmit;

type TripPublicRow = Prisma.TripGetPayload<{
  include: typeof tripPublicInclude;
  omit: typeof tripPublicOmit;
}>;

function formatPublicTrip<T extends TripPublicRow>(trip: T) {
  return {
    ...trip,
    baseFare: formatDecimal(trip.baseFare),
    currentFare: formatDecimal(trip.currentFare),
    // A left join in TypeORM: a trip whose company row is missing showed null.
    company: (trip.company as typeof trip.company | null) ?? null,
    originCity: toCityResponse(trip.originCity),
    destinationCity: toCityResponse(trip.destinationCity),
  };
}

/** A booking as its booker sees it (F28, PB10): getMyBookings and getMyBooking. */
export const myBookingSelect = {
  id: true,
  bookingReference: true,
  bookingType: true,
  status: true,
  fare: true,
  platformFee: true,
  totalAmount: true,
  expiresAt: true,
  createdAt: true,
  tripId: true,
  trip: {
    select: {
      departureTime: true,
      arrivalTime: true,
      status: true,
      company: { select: { name: true } },
      originCity: { select: { cityName: true } },
      destinationCity: { select: { cityName: true } },
      originTerminal: { select: { name: true } },
      destinationTerminal: { select: { name: true } },
      // My bookings: the card's bus class; the boarding pass's coach and
      // plate (user decision 2026-12-31: the bus, not crew data)
      bus: {
        select: {
          busNumber: true,
          plateNumber: true,
          model: { select: { class: true } },
        },
      },
    },
  },
  passengers: {
    select: {
      seatNumber: true,
      ticketNumber: true,
      // The boarding pass's "Fare paid" for this seat
      totalAmount: true,
      cancelledAt: true,
      isBoarded: true,
      boardingToken: true,
      savedPassengerId: true,
      passenger: { select: { fullName: true, phoneNumber: true } },
    },
  },
  // My bookings: "Paid via …"
  payments: {
    where: { status: DbPaymentStatus.completed },
    select: { paymentMetadata: true },
    orderBy: { paymentInitiatedAt: 'desc' },
    take: 1,
  },
} satisfies Prisma.BookingSelect;

export function formatMyBooking(
  row: Prisma.BookingGetPayload<{ select: typeof myBookingSelect }>,
) {
  return {
    id: row.id,
    bookingReference: row.bookingReference,
    bookingType: row.bookingType,
    status: row.status,
    fare: formatDecimal(row.fare),
    platformFee: formatDecimal(row.platformFee),
    totalAmount: formatDecimal(row.totalAmount),
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    tripId: row.tripId,
    // The gateway of the completed payment; null while unpaid.
    paymentGateway: row.payments[0]
      ? gatewayOf(row.payments[0].paymentMetadata)
      : null,
    trip: {
      company: row.trip.company.name,
      origin: row.trip.originCity.cityName,
      destination: row.trip.destinationCity.cityName,
      originTerminal: row.trip.originTerminal.name,
      destinationTerminal: row.trip.destinationTerminal.name,
      departureTime: row.trip.departureTime,
      arrivalTime: row.trip.arrivalTime,
      status: row.trip.status,
      busClass: row.trip.bus.model.class,
      busNumber: row.trip.bus.busNumber,
      plateNumber: row.trip.bus.plateNumber,
    },
    passengers: row.passengers
      .map((p) => ({
        passengerName: p.passenger.fullName,
        phone: p.passenger.phoneNumber,
        seat: p.seatNumber,
        ticketNumber: p.ticketNumber,
        amount: formatDecimal(p.totalAmount),
        cancelled: p.cancelledAt !== null,
        boarded: p.isBoarded,
        qrToken: activeQrToken(row.status, p),
        savedPassengerId: p.savedPassengerId,
      }))
      .sort((a, b) =>
        a.seat.localeCompare(b.seat, undefined, { numeric: true }),
      ),
  };
}

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly seatInventory: SeatInventoryService,
    private readonly lookupLimiter: BookingLookupLimiter,
    private readonly savedPassengers: SavedPassengersService,
    private readonly starPay: StarPayClient,
    private readonly chapa: ChapaClient,
  ) {}

  /**
   * F48 (FR05–FR07, RR04; user decisions 2026-12-22): bookable trips between
   * two cities on an Ethiopian day, filtered by seat fare, departure time
   * (HH:MM Ethiopian), bus class and company; sorted by seat fare, departure,
   * arrival or company rating (highest first by default; companies without
   * reviews last); ties by departure. Each trip's company carries its rating
   * (F45, shown reviews only). Paged: `data` stays the list, `meta` beside it.
   * A route has few trips a day, so they are sorted and paged here.
   */
  async searchTrips(options: SearchTripsQueryDto) {
    const { departureCityId, arrivalCityId, departureDate } = options;
    const page = options.page ?? 1;
    const limit = options.limit ?? 10;
    // F36: trips departing on that Ethiopian day. The web app sends a
    // browser Date.toString() (with its offset); YYYY-MM-DD is taken as is.
    const date = ethiopianDayFrom(departureDate);
    if (!date) throw new BadRequestException('departureDate must be a date.');
    const { gte: startOfDay, lte: endOfDay } = ethiopianDayRange(date);
    if (
      options.minPrice !== undefined &&
      options.maxPrice !== undefined &&
      options.minPrice > options.maxPrice
    ) {
      throw new BadRequestException('minPrice must not be more than maxPrice.');
    }
    if (
      options.departureFrom &&
      options.departureTo &&
      options.departureFrom > options.departureTo
    ) {
      throw new BadRequestException(
        'departureFrom must not be after departureTo.',
      );
    }

    // TypeORM compared `id = NULL` for a missing city: no trips.
    if (!departureCityId || !arrivalCityId) {
      return buildPaginatedResponse([], 0, page, limit);
    }

    const at = (time: string, seconds: string) =>
      new Date(`${date}T${time}:${seconds}${ETHIOPIAN_UTC_OFFSET}`);
    const trips = await this.prisma.trip.findMany({
      where: {
        originCityId: departureCityId,
        destinationCityId: arrivalCityId,
        AND: [
          { departureTime: { gte: startOfDay, lte: endOfDay } },
          ...(options.departureFrom
            ? [{ departureTime: { gte: at(options.departureFrom, '00.000') } }]
            : []),
          ...(options.departureTo
            ? [{ departureTime: { lte: at(options.departureTo, '59.999') } }]
            : []),
          ...(options.minPrice !== undefined
            ? [{ baseFare: { gte: new Prisma.Decimal(options.minPrice) } }]
            : []),
          ...(options.maxPrice !== undefined
            ? [{ baseFare: { lte: new Prisma.Decimal(options.maxPrice) } }]
            : []),
          ...(options.busClass?.length
            ? [{ bus: { model: { class: { in: options.busClass } } } }]
            : []),
          ...(options.companyId?.length
            ? [{ companyId: { in: options.companyId } }]
            : []),
          // F34: only trips that can still be booked
          bookableTripsWhere(new Date()),
        ],
      },
      include: tripPublicInclude,
      omit: tripPublicOmit,
      // TypeORM ordered by departureTime only (ties in no defined order).
      orderBy: [{ departureTime: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });

    const ratings = await companyRatings(this.prisma, [
      ...new Set(trips.map((t) => t.companyId)),
    ]);
    const ratingOf = (companyId: string) =>
      ratings.get(companyId) ?? { average: null, count: 0 };
    const sortBy = options.sortBy ?? 'departure';
    const descending =
      (options.sortOrder ?? (sortBy === 'rating' ? 'DESC' : 'ASC')) === 'DESC';
    const compare = (a: (typeof trips)[number], b: (typeof trips)[number]) => {
      let result = 0;
      if (sortBy === 'price') result = a.baseFare.comparedTo(b.baseFare);
      if (sortBy === 'arrival') {
        result = a.arrivalTime.getTime() - b.arrivalTime.getTime();
      }
      if (sortBy === 'departure') {
        result = a.departureTime.getTime() - b.departureTime.getTime();
      }
      if (sortBy === 'rating') {
        const ra = ratingOf(a.companyId).average;
        const rb = ratingOf(b.companyId).average;
        // without reviews: last, whichever the order
        if (ra === null || rb === null) {
          if (ra !== rb) return ra === null ? 1 : -1;
        } else {
          result = ra - rb;
        }
      }
      return descending ? -result : result;
    };
    // stable: the departure order from the query breaks ties
    const sorted = [...trips].sort(compare);
    const { skip, take } = toSkipTake(page, limit);
    const data = sorted.slice(skip, skip + take).map((trip) => {
      const formatted = formatPublicTrip(trip);
      return {
        ...formatted,
        company: formatted.company
          ? { ...formatted.company, rating: ratingOf(trip.companyId) }
          : null,
      };
    });
    return buildPaginatedResponse(data, trips.length, page, limit);
  }

  async getTripDetail(id: string) {
    // HoldExpiryScheduler releases expired holds every minute (F07); this call
    // also shows a hold that expired since the last run as free.
    await this.releaseExpiredHolds();

    const trip = id
      ? await this.prisma.trip.findUnique({
          where: { id },
          include: {
            ...tripPublicInclude,
            tripSeats: { select: { id: true, seatNumber: true, status: true } },
          },
          omit: tripPublicOmit,
        })
      : null;

    if (!trip) {
      throw new NotFoundException('Invalid trip selected.');
    }

    // F34 (user decision): the page still loads for a trip that can no longer
    // be booked, marked so; booking it is refused.
    const company = await this.prisma.transportCompany.findUnique({
      where: { id: trip.companyId },
      select: { status: true },
    });
    const problem = tripBookingProblem({
      status: trip.status,
      departureTime: trip.departureTime,
      companyStatus: company?.status ?? '',
    });
    // What one seat costs now, as createBooking charges it (F05), so the seat
    // page can show the fee before booking. createBooking recalculates it.
    const seat = seatAmounts(
      trip.baseFare,
      await this.findServiceFee(trip.companyId),
    );
    const gateway = paymentGateway();
    const gatewayFee = await enabledGatewayFee(this.prisma, gateway);
    return {
      ...formatPublicTrip(trip),
      bookable: problem === null,
      notBookableReason: problem,
      pricing: {
        fare: formatDecimal(seat.fare),
        platformFee: formatDecimal(seat.platformFee),
        total: formatDecimal(seat.total),
        // The gateway a booking would pay through now, and the processing fee
        // it adds on top (its enabled gateway_fees row; none: null), so the
        // seat page can estimate it for the seats chosen (decisions
        // 2026-12-29). percentage: of the booking total; fixed: ETB per
        // payment. Display only.
        gateway,
        gatewayFeeType: gatewayFee?.type ?? null,
        gatewayFeeValue: gatewayFee ? formatDecimal(gatewayFee.value) : null,
      },
    };
  }

  /**
   * Expires PENDING bookings whose payment window has passed and frees their
   * held seats on the booking's own trip. Bookings locked by a concurrent
   * payment callback (or another expiry run) are skipped, not waited for.
   * Passenger rows are kept for history.
   */
  async releaseExpiredHolds(): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const expiredBookings = await tx.$queryRaw<LockedBooking[]>`
        SELECT id, status::text AS status, "tripId"
        FROM bookings
        WHERE status = ${BookingStatus.PENDING}::bookings_status_enum
          AND "expiresAt" <= NOW()
        ORDER BY id ASC
        LIMIT ${EXPIRY_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED`;

      for (const booking of expiredBookings) {
        await this.releaseBookingHold(
          tx,
          booking,
          BookingStatus.EXPIRED,
          'Payment timeout',
          DbPaymentStatus.expired,
        );
      }

      return expiredBookings.length;
    }, TX_OPTIONS);
  }

  /**
   * Public ticket lookup. Ticket numbers are only unique per trip (Q9), so the
   * passenger's phone number is required as well; a wrong phone gives the same
   * "not found" as a wrong number. If the same phone holds the same number on
   * several trips, the latest departure is returned. A passenger without a
   * phone of their own is found by the booking's contact phone (F26). Failed
   * lookups are limited per phone and per number (F27).
   */
  async getBookingDetailByBookingNumber(bookingNumber: string, phone: string) {
    // F53: a repeated query parameter arrives as an array
    if (typeof phone !== 'string' || !phone.trim()) {
      throw new BadRequestException('The passenger phone number is required.');
    }

    const phones = phoneSpellings(phone);

    // Prisma would ignore an undefined filter: a missing number is not found.
    const data = await this.lookupLimiter.attempt(
      phone,
      `ticket:${bookingNumber ?? ''}`,
      () =>
        !bookingNumber
          ? Promise.resolve(null)
          : this.prisma.bookingPassenger.findFirst({
              where: {
                ticketNumber: bookingNumber,
                OR: [
                  { passenger: { phoneNumber: { in: phones } } },
                  {
                    passenger: {
                      OR: [{ phoneNumber: null }, { phoneNumber: '' }],
                    },
                    booking: { contactPhone: { in: phones } },
                  },
                ],
              },
              orderBy: [{ trip: { departureTime: 'desc' } }, { id: 'asc' }],
              include: {
                passenger: true,
                booking: {
                  include: {
                    trip: {
                      include: {
                        company: true,
                        bus: true,
                        originCity: true,
                        destinationCity: true,
                      },
                    },
                  },
                },
              },
            }),
    );

    if (!data) {
      throw new NotFoundException(`Ticket number: ${bookingNumber} not found`);
    }

    const trip = data.booking.trip;
    return {
      id: data.id,
      passengerName: data.passenger.fullName,
      company: trip.company.name,
      plateNumber: trip.bus.plateNumber,
      busNumber: trip.bus.busNumber,
      tripStatus: trip.status,
      // F27: the name the app reads (was `BookingStatus`). A seat cancelled on
      // its own (F29) shows as cancelled.
      bookingStatus: data.cancelledAt ? 'cancelled' : data.booking.status,
      departure: trip.originCity.cityName,
      destination: trip.destinationCity.cityName,
      tripDuration: trip.estimatedDuration,
      departureAt: trip.departureTime,
      arrivalAt: trip.arrivalTime,
      fare: formatDecimal(trip.baseFare),
      esitmatedDurateion: trip.estimatedDuration,
      seat: data.seatNumber,
      // F30: what the QR code carries, while the seat can still board
      qrToken: activeQrToken(data.booking.status, data),
    };
  }

  /**
   * Public lookup by booking reference and phone (F27, user decisions). The
   * booking's contact phone sees every passenger; a passenger's own phone sees
   * only that passenger; any other phone, or an unknown reference, is the same
   * 404. Failed lookups are limited per phone and per reference.
   */
  async lookupBookingByReference(reference: string, phone: string) {
    // F53: a repeated query parameter arrives as an array
    if (typeof reference !== 'string' || !reference.trim()) {
      throw new BadRequestException('The booking reference is required.');
    }
    if (typeof phone !== 'string' || !phone.trim()) {
      throw new BadRequestException('The phone number is required.');
    }
    const bookingReference = reference.trim().toUpperCase();
    const phones = phoneSpellings(phone);

    const found = await this.lookupLimiter.attempt(
      phone,
      `reference:${bookingReference}`,
      async () => {
        if (!BOOKING_REFERENCE_PATTERN.test(bookingReference)) return null;
        const booking = await this.prisma.booking.findUnique({
          where: { bookingReference },
          include: {
            trip: {
              include: {
                company: { select: { name: true } },
                bus: { select: { plateNumber: true, busNumber: true } },
                originCity: { select: { cityName: true } },
                destinationCity: { select: { cityName: true } },
              },
            },
            passengers: {
              include: { passenger: true },
              orderBy: { seatNumber: 'asc' },
            },
          },
        });
        if (!booking) return null;

        const isContact =
          !!booking.contactPhone && phones.includes(booking.contactPhone);
        const passengers = isContact
          ? booking.passengers
          : booking.passengers.filter(
              (p) =>
                !!p.passenger.phoneNumber &&
                phones.includes(p.passenger.phoneNumber),
            );
        return passengers.length > 0 ? { booking, passengers } : null;
      },
    );

    if (!found) {
      throw new NotFoundException('Booking not found.');
    }

    const { booking, passengers } = found;
    const trip = booking.trip;
    return {
      bookingReference: booking.bookingReference,
      bookingStatus: booking.status,
      bookedBy: booking.contactName,
      company: trip.company.name,
      plateNumber: trip.bus.plateNumber,
      busNumber: trip.bus.busNumber,
      tripStatus: trip.status,
      departure: trip.originCity.cityName,
      destination: trip.destinationCity.cityName,
      departureAt: trip.departureTime,
      arrivalAt: trip.arrivalTime,
      tripDuration: trip.estimatedDuration,
      passengers: passengers
        .map((p) => ({
          passengerName: p.passenger.fullName,
          seat: p.seatNumber,
          ticketNumber: p.ticketNumber,
          // F29: a seat cancelled on its own
          cancelled: p.cancelledAt !== null,
          // F30
          boarded: p.isBoarded,
          qrToken: activeQrToken(booking.status, p),
        }))
        .sort((a, b) =>
          a.seat.localeCompare(b.seat, undefined, { numeric: true }),
        ),
    };
  }

  /**
   * Any policy of the company, enabled or not (kept as it was). Public, so the
   * company is its public profile only (F13).
   */
  async getCancellationPolicyByCompanyId(id: string) {
    const policy = id
      ? await this.prisma.cancellationPolicy.findFirst({
          where: { companyId: id },
          include: { company: { select: companyPublicSelect }, tiers: true },
        })
      : null;

    return policy
      ? { ...policy, tiers: policy.tiers.map(toTierResponse) }
      : null;
  }

  /**
   * F28 (user decisions): a signed-in passenger is the booker and payer, with
   * the account's name and phone as the contact; the booking is `self` when its
   * only passenger is that user (their phone, or none), otherwise `proxy`. A
   * guest books with the contact details given; a passenger may have their own
   * phone or none (user decision 2026-12-28, relaxing BR08). A sale (F31)
   * books for the customer given, on the sales person's own company's trips,
   * and passengers may have their own phones.
   */
  async createBooking(
    data: CreateBookingDTO,
    actor?: BookingActor | null,
  ): Promise<OnlineBookingResult>;
  async createBooking(
    data: CreateBookingDTO,
    actor: BookingActor | null,
    sale: SalesContext,
  ): Promise<OnlineBookingResult | CashSaleResult>;
  async createBooking(
    data: CreateBookingDTO,
    actor?: BookingActor | null,
    sale?: SalesContext | null,
  ): Promise<OnlineBookingResult | CashSaleResult> {
    const cash = sale?.payment === 'cash';
    if (!data.passengers || data.passengers.length === 0) {
      throw new BadRequestException('At least one passenger is required');
    }

    // BR01 (F21), also checked here for callers that skip the DTO validation.
    if (data.passengers.length > MAX_SEATS_PER_BOOKING) {
      throw new BadRequestException(
        `At most ${MAX_SEATS_PER_BOOKING} seats can be booked at once.`,
      );
    }

    const account =
      actor?.userId && actor.realm && PASSENGER_REALMS.includes(actor.realm)
        ? await this.prisma.user.findUnique({
            where: { id: actor.userId },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              phone: true,
              enabled: true,
            },
          })
        : null;
    if (
      actor?.userId &&
      actor.realm &&
      PASSENGER_REALMS.includes(actor.realm)
    ) {
      if (!account || !account.enabled) {
        throw new UnauthorizedException(SESSION_INVALID);
      }
    }

    // F42: saved passengers are replaced by their details first, so every rule
    // below (guest, self or proxy, overlap) sees the copied values.
    data = {
      ...data,
      passengers: await this.savedPassengers.resolveForBooking(
        account?.id ?? null,
        data.passengers,
      ),
    };

    // F26: the contact person books and pays. Numbers are stored as 09…
    // whichever way they were typed.
    const contactName = account
      ? `${account.firstName} ${account.lastName}`.trim()
      : (data.contactPersonName?.trim() ?? '');
    const contactPhone = normalizeEthiopianPhone(
      account ? account.phone : (data.contactPersonPhone ?? ''),
    );
    if (!contactName || !contactPhone) {
      throw new BadRequestException(
        'The contact name and phone number are required.',
      );
    }

    const passengerPhones = data.passengers.map((passenger) =>
      passenger.phone?.trim() ? normalizeEthiopianPhone(passenger.phone) : null,
    );
    const forOthers = passengerPhones.some(
      (phone) => phone !== null && phone !== contactPhone,
    );
    // User decision 2026-12-28 (relaxes BR08 for guests): a guest may give
    // each passenger's own phone; a passenger without one is told through the
    // contact phone. A guest booking is proxy only when some passenger has a
    // phone of their own, so they are told who booked for them (PB07).
    const bookingType =
      forOthers || ((account || sale) && data.passengers.length > 1)
        ? BookingType.PROXY
        : BookingType.SELF;

    const seatNumbers = data.passengers.map(
      (passenger) => passenger.seatNumber,
    );

    const uniqueSeatNumbers = new Set(seatNumbers);

    if (uniqueSeatNumbers.size !== seatNumbers.length) {
      throw new ConflictException(
        'The same seat cannot be selected more than once',
      );
    }

    // Checked before anything is held: without it the gateway has nowhere to
    // send the passenger back to (and Chapa cannot be called without its key).
    // A cash sale (F31) has no online payment. Every online payment, counter
    // sales included, goes through the configured gateway (user decision
    // 2026-12-28).
    const gateway = paymentGateway();

    const redirectUrl = cash ? null : paymentReturnUrl(gateway);
    if (!cash && !redirectUrl) {
      this.logger.error(
        `${RETURN_URL_SETTING[gateway]} is missing or not an http(s) URL; bookings are refused`,
      );
      throw new ServiceUnavailableException(
        'Online payment is not available right now. Please try again later.',
      );
    }
    if (!cash && gateway === 'chapa' && !chapaSecretKey()) {
      this.logger.error('CHAPA_API_KEY is missing; bookings are refused');
      throw new ServiceUnavailableException(
        'Online payment is not available right now. Please try again later.',
      );
    }

    const trip = data.tripId
      ? await this.prisma.trip.findUnique({
          where: { id: data.tripId },
          include: {
            originCity: true,
            destinationCity: true,
            company: { select: { status: true } },
          },
        })
      : null;

    // F31: sales staff sell only their own company's trips.
    if (!trip || (sale && trip.companyId !== sale.companyId)) {
      throw new NotFoundException(`Invalid trip`);
    }

    this.assertTripBookable({
      status: trip.status,
      departureTime: trip.departureTime,
      companyStatus: trip.company.status,
    });

    const policy = await this.prisma.cancellationPolicy.findFirst({
      where: { companyId: trip.companyId, enabled: true },
      select: { id: true },
    });

    const policyId = policy ? policy.id : undefined;

    // F05: every seat pays baseFare plus the configured service fee; the
    // booking, its passenger rows and the StarPay order use these amounts.
    const seat = seatAmounts(
      trip.baseFare,
      await this.findServiceFee(trip.companyId),
    );
    const amounts = bookingAmounts(seat, data.passengers.length);

    const _items = data.passengers.map((p: { fullName: string }) => {
      return {
        productId: data.tripId,
        quantity: 1,
        item_name: `${p.fullName} - ${trip.originCity.cityName} to ${trip.destinationCity.cityName}`,
        unit_price: seat.total.toNumber(),
      };
    });

    // A guest contact person is recorded as a user (F26, user decision) before
    // the hold, so a race on a new phone number never aborts the hold.
    const booker = account
      ? { id: account.id }
      : await this.findOrCreateBooker(contactName, contactPhone);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000); // 10 minutes from now
    const outbox: OutboxItem[] = [];

    // ---------------------------------------------------
    // Transaction 1: hold the seats. Short; no external calls inside.
    // ---------------------------------------------------
    const { bookingId, bookingReference } = await this.prisma.$transaction(
      async (tx) => {
        // The trip loaded above is only used for display values; re-check the
        // status inside the transaction and never write that stale row back.
        // F40: a key-share lock, so a trip being edited or cancelled (locked
        // FOR UPDATE) is read after that change commits. KEY SHARE, not SHARE:
        // parallel bookings update the trip seat counters below, and a SHARE
        // lock held by each of them would deadlock those updates.
        await tx.$queryRaw`SELECT id FROM trips WHERE id = ${trip.id}::uuid FOR KEY SHARE`;
        const currentTrip = await tx.trip.findUnique({
          where: { id: trip.id },
          select: {
            id: true,
            status: true,
            departureTime: true,
            arrivalTime: true,
            company: { select: { status: true } },
          },
        });

        if (!currentTrip) {
          throw new NotFoundException(`Invalid trip`);
        }

        this.assertTripBookable({
          status: currentTrip.status,
          departureTime: currentTrip.departureTime,
          companyStatus: currentTrip.company.status,
        });

        // F41 (BR05, BR11): no passenger on two trips at overlapping times.
        // Before the seat locks: it takes per-passenger advisory locks.
        await assertNoPassengerOverlap(
          tx,
          currentTrip,
          passengerIdentities(data.passengers),
          now,
        );

        const requestedPassengers = [...data.passengers].sort((a, b) =>
          a.seatNumber.localeCompare(b.seatNumber),
        );

        // Locks every requested seat of THIS trip (400 if missing, 409 if taken).
        const lockedSeats = await this.seatInventory.lockAvailableSeats(
          tx,
          trip.id,
          requestedPassengers.map((passenger) => passenger.seatNumber),
        );

        const seatByNumber = new Map(
          lockedSeats.map((seat) => [seat.seatNumber, seat]),
        );

        // create booking
        const bookingReference = await this.newBookingReference(tx);
        const savedBooking = await tx.booking.create({
          data: {
            bookingReference,
            bookerId: booker.id,
            contactName,
            contactPhone,
            bookingType: bookingType as string as DbBookingType,
            status: dbBookingStatus(BookingStatus.PENDING),
            fare: amounts.fare,
            platformFee: amounts.platformFee,
            totalAmount: amounts.total,
            expiresAt,
            tripId: trip.id,
            cancellationPolicyId: policyId,
            createdById: sale?.salesUserId ?? null,
          },
          select: { id: true },
        });

        // F56: the passengers and their seats in two inserts, not two per passenger
        const passengerRows: Prisma.PassengerCreateManyInput[] = [];
        const seatRows: Prisma.BookingPassengerCreateManyInput[] = [];
        for (const passengerData of requestedPassengers) {
          const tripSeat = seatByNumber.get(passengerData.seatNumber)!;
          // F26: none of their own is allowed; the contact phone is used.
          const phoneNumber = passengerData.phone?.trim()
            ? normalizeEthiopianPhone(passengerData.phone)
            : null;
          const passengerId = randomUUID();
          passengerRows.push({
            id: passengerId,
            phoneNumber,
            fullName: passengerData.fullName,
            idNumber: passengerData.idNumber,
          });

          // F42: the saved passenger this seat is for; "save" adds the
          // passenger to the booker's list (never the account holder).
          const isAccountHolder =
            passengerData.fullName.trim().toLowerCase() ===
              contactName.toLowerCase() &&
            (phoneNumber === null || phoneNumber === contactPhone);
          const savedPassengerId =
            passengerData.savedPassengerId ??
            (account && passengerData.save && !isAccountHolder
              ? await this.savedPassengers.saveFromBooking(tx, account.id, {
                  fullName: passengerData.fullName,
                  phone: phoneNumber,
                  idNumber: passengerData.idNumber,
                })
              : null);

          seatRows.push({
            bookingId: savedBooking.id,
            passengerId,
            tripSeatId: tripSeat.id,
            tripId: trip.id,
            seatNumber: passengerData.seatNumber,
            platformFee: seat.platformFee,
            totalAmount: seat.total,
            isBoarded: false,
            savedPassengerId,
          });
        }
        await tx.passenger.createMany({ data: passengerRows });
        await tx.bookingPassenger.createMany({ data: seatRows });

        // AVAILABLE → HELD for exactly these seats of this trip, owned by this
        // booking; decrements this trip's counter once.
        await this.seatInventory.holdSeats(
          tx,
          trip.id,
          lockedSeats.map((seat) => seat.id),
          savedBooking.id,
          expiresAt,
        );

        // F26: the payment attempt, pending until StarPay's callback. The
        // contact person is the payer; StarPay does not tell us the method.
        await tx.payment.create({
          data: {
            transactionReference: bookingReference,
            bookingId: savedBooking.id,
            payerId: booker.id,
            companyId: trip.companyId,
            status: DbPaymentStatus.pending,
            amount: amounts.total,
            platformFee: amounts.platformFee,
            netAmount: amounts.total.minus(amounts.platformFee),
            paymentInitiatedAt: now,
            paymentMetadata: { gateway: cash ? 'cash' : gateway },
            // F31: a counter sale
            ...(sale ? { paymentChannel: DbPaymentChannel.agent } : {}),
            ...(cash ? { paymentMethod: DbPaymentMethod.cash } : {}),
          },
        });

        // F31: cash was received at the counter: confirm in this transaction,
        // as a PAID callback would (tickets, QR tokens, SMS after commit).
        if (cash) {
          const outcome = await this.applyPaidCallback(
            tx,
            {
              id: savedBooking.id,
              status: BookingStatus.PENDING,
              tripId: trip.id,
            },
            outbox,
            sale,
          );
          if (outcome !== 'confirmed') {
            throw new ConflictException(
              'The booking could not be confirmed. Please try again.',
            );
          }
        }

        return { bookingId: savedBooking.id, bookingReference };
      },
      TX_OPTIONS,
    );

    if (cash) {
      this.sendNotifications(outbox, `cash booking ${bookingId}`);
      return {
        booking: {
          id: bookingId,
          bookingReference,
          status: BookingStatus.CONFIRMED,
          totalAmount: formatDecimal(amounts.total),
          payment: 'cash' as const,
        },
      };
    }

    const heldBooking = {
      id: bookingId,
      bookingReference,
      status: BookingStatus.PENDING,
      expiresAt,
      totalAmount: formatDecimal(amounts.total),
    };

    // ---------------------------------------------------
    // Chapa (user decision 2026-12-28): its hosted payment page, after the
    // seats are committed as held. Its reply is answered in StarPay's shape.
    // ---------------------------------------------------
    if (gateway === 'chapa') {
      let payment: ChapaHostedPayment;
      try {
        payment = await this.chapa.createHostedPayment({
          amountCents: amounts.total.mul(100).toDecimalPlaces(0).toNumber(),
          merchantReference: bookingReference,
          customerName: contactName,
          customerPhoneNumber: contactPhone,
          title: `Pro-Bus booking ${bookingReference}`,
          description: `${trip.originCity.cityName} to ${trip.destinationCity.cityName}, ${data.passengers.length} seat(s)`,
          returnUrl: returnUrlFor(redirectUrl!, bookingId),
          bookingId,
        });
      } catch (error) {
        this.logger.error(
          `Chapa payment creation failed for booking ${bookingId}: ${(error as Error)?.message}${chapaErrorDetail(error)}`,
        );
        await this.cancelPendingBooking(bookingId, 'Payment initiation failed');
        throw new BadGatewayException(
          'Unable to initiate payment. Please try again.',
        );
      }

      await this.saveGatewayOrder(bookingId, payment.reference, 'Chapa');

      return {
        status: 'success',
        data: {
          order_id: payment.reference,
          payment_url: payment.checkoutUrl,
          expires_at: payment.expiresAt,
        },
        gateway,
        booking: heldBooking,
      };
    }

    // ---------------------------------------------------
    // Create the StarPay order after the seats are committed as held.
    // ---------------------------------------------------
    let order: StarPayCreateOrderResponse;
    try {
      order = await this.starPay.createOrder({
        amount: amounts.total.toNumber(),
        description: `${trip.originCity.cityName} to ${trip.destinationCity.cityName}`,
        customerName: contactName,
        customerPhoneNumber: contactPhone,
        items: _items,
        expiredAt: expiresAt,
        redirectUrl: returnUrlFor(redirectUrl!, bookingId),
        orderReference: bookingId,
      });
    } catch (error) {
      // StarPay's own reason (e.g. GEN_019 "description can only contain …"):
      // its error code and message only, never the request.
      const reason = (
        error as {
          response?: {
            data?: { error?: { code?: unknown; message?: unknown } };
          };
        }
      )?.response?.data?.error;
      const text = (value: unknown) =>
        typeof value === 'string' || typeof value === 'number'
          ? String(value)
          : '';
      const detail =
        reason && (text(reason.code) || text(reason.message))
          ? ` (${text(reason.code)}: ${text(reason.message)})`
          : '';
      this.logger.error(
        `StarPay order creation failed for booking ${bookingId}: ${(error as Error)?.message}${detail}`,
      );
      await this.cancelPendingBooking(bookingId, 'Payment initiation failed');
      throw new BadGatewayException(
        'Unable to initiate payment. Please try again.',
      );
    }

    const orderId = order?.data?.order_id;
    if (typeof orderId !== 'string' && typeof orderId !== 'number') {
      this.logger.error(
        `StarPay returned no order id for booking ${bookingId}`,
      );
      await this.cancelPendingBooking(bookingId, 'Payment initiation failed');
      throw new BadGatewayException(
        'Unable to initiate payment. Please try again.',
      );
    }

    await this.saveGatewayOrder(bookingId, String(orderId), 'StarPay');

    // StarPay's reply as before (the app reads data.payment_url), plus our
    // booking so the app can follow it after the payment (F25).
    return {
      ...order,
      gateway,
      booking: heldBooking,
    };
  }

  /**
   * Records the gateway's order id on the held booking and its payment row.
   * If the booking left PENDING in the moments since the hold committed, the
   * order exists, so a payment may still arrive: the booking is flagged.
   */
  private async saveGatewayOrder(
    bookingId: string,
    orderId: string,
    gatewayName: string,
  ): Promise<void> {
    const saved = await this.prisma.booking.updateMany({
      where: {
        id: bookingId,
        status: dbBookingStatus(BookingStatus.PENDING),
        orderNumber: null,
      },
      data: { orderNumber: orderId },
    });

    if (saved.count === 1) {
      await this.prisma.payment.updateMany({
        where: {
          bookingId,
          status: DbPaymentStatus.pending,
          gatewayTransactionId: null,
        },
        data: { gatewayTransactionId: orderId },
      });
      return;
    }

    this.logger.error(
      `${gatewayName} order ${orderId} created but booking ${bookingId} is no longer pending`,
    );
    await this.prisma.booking.updateMany({
      where: { id: bookingId },
      data: {
        reviewRequired: true,
        reviewReason: `${gatewayName} order ${orderId} created after the booking left pending`,
      },
    });
  }

  /**
   * The signed-in passenger's bookings, made for themselves or for others
   * (F28, PB10), newest first, with each passenger's seat and ticket number.
   * F42: optionally only those with a seat for one of the user's saved
   * passengers.
   */
  async getMyBookings(userId: string, options: MyBookingsQueryDto) {
    const page = options.page ?? 1;
    const limit = options.limit ?? 10;
    const where: Prisma.BookingWhereInput = {
      bookerId: userId,
      ...(options.savedPassengerId
        ? {
            passengers: {
              some: { savedPassengerId: options.savedPassengerId },
            },
          }
        : {}),
    };

    const [rows, totalItems] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        select: myBookingSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.booking.count({ where }),
    ]);

    return buildPaginatedResponse(
      rows.map(formatMyBooking),
      totalItems,
      page,
      limit,
    );
  }

  /**
   * One of the signed-in user's bookings by id, as in getMyBookings (F28):
   * for the page StarPay returns to, so the booker sees each passenger's
   * ticket number and QR code. Someone else's booking is 404, like a missing one.
   */
  async getMyBooking(userId: string, id: string) {
    const row = await this.prisma.booking.findFirst({
      where: { id, bookerId: userId },
      select: myBookingSelect,
    });
    if (!row) throw new NotFoundException('Booking not found.');
    return formatMyBooking(row);
  }

  /**
   * Public status of one booking, by its id (F25), for the payment-return
   * page. Status, hold expiry, amount, trip and seats only: no names, phone
   * numbers or ticket numbers (user decision).
   */
  async getBookingStatus(id: string) {
    let booking = await this.readBookingStatus(id);

    if (!booking) {
      throw new NotFoundException('Booking not found.');
    }

    // Chapa: while the return page polls a pending booking, ask Chapa (not
    // its webhook, which may not be set up) whether it was paid.
    if (
      booking.status === dbBookingStatus(BookingStatus.PENDING) &&
      gatewayOf(booking.payments[0]?.paymentMetadata) === 'chapa' &&
      (await this.refreshChapaPayment(id))
    ) {
      booking = (await this.readBookingStatus(id)) ?? booking;
    }

    const gateway = gatewayOf(booking.payments[0]?.paymentMetadata);
    // Estimated from the gateway's enabled fee (gateway_fees): the gateway
    // adds it on top; shown before paying. No enabled fee, or cash: none.
    const rate =
      gateway === 'chapa' || gateway === 'starpay'
        ? await enabledGatewayFee(this.prisma, gateway)
        : null;
    const charge = rate ? gatewayCharge(booking.totalAmount, rate) : null;

    return {
      id: booking.id,
      bookingReference: booking.bookingReference,
      status: booking.status,
      expiresAt: booking.expiresAt,
      fare: formatDecimal(booking.fare),
      platformFee: formatDecimal(booking.platformFee),
      totalAmount: formatDecimal(booking.totalAmount),
      tripId: booking.tripId,
      paymentGateway: gateway,
      gatewayFee: charge ? formatDecimal(charge.fee) : null,
      gatewayTotal: charge ? formatDecimal(charge.charged) : null,
      gatewayFeeType: rate?.type ?? null,
      gatewayFeeValue: rate ? formatDecimal(rate.value) : null,
      trip: {
        company: booking.trip.company.name,
        origin: booking.trip.originCity.cityName,
        destination: booking.trip.destinationCity.cityName,
        departureTime: booking.trip.departureTime,
        arrivalTime: booking.trip.arrivalTime,
      },
      seats: booking.passengers
        .map((p) => p.seatNumber)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
    };
  }

  private readBookingStatus(id: string) {
    return this.prisma.booking.findUnique({
      where: { id },
      select: {
        id: true,
        bookingReference: true,
        status: true,
        expiresAt: true,
        fare: true,
        platformFee: true,
        totalAmount: true,
        tripId: true,
        trip: {
          select: {
            departureTime: true,
            arrivalTime: true,
            company: { select: { name: true } },
            originCity: { select: { cityName: true } },
            destinationCity: { select: { cityName: true } },
          },
        },
        passengers: { select: { seatNumber: true } },
        payments: {
          select: { paymentMetadata: true },
          orderBy: { paymentInitiatedAt: 'desc' },
          take: 1,
        },
      },
    });
  }

  /**
   * Polls only: when Chapa was last asked about each booking, so a page that
   * polls every few seconds asks Chapa at most once per CHAPA_POLL_INTERVAL_MS.
   */
  private readonly chapaCheckedAt = new Map<string, number>();

  /**
   * Asks Chapa about a pending booking for the polling return page. True if
   * the booking changed. Never throws: a Chapa outage leaves it pending, and
   * the hold expires as usual.
   */
  private async refreshChapaPayment(bookingId: string): Promise<boolean> {
    const now = Date.now();
    const last = this.chapaCheckedAt.get(bookingId);
    if (last !== undefined && now - last < CHAPA_POLL_INTERVAL_MS) {
      return false;
    }
    if (this.chapaCheckedAt.size > 1000) {
      for (const [id, at] of this.chapaCheckedAt) {
        if (now - at >= CHAPA_POLL_INTERVAL_MS) this.chapaCheckedAt.delete(id);
      }
    }
    this.chapaCheckedAt.set(bookingId, now);

    try {
      const outcome = await this.settleChapaPayment(bookingId);
      return outcome !== 'pending' && outcome !== 'ignored';
    } catch (error) {
      this.logger.warn(
        `Chapa verification failed for booking ${bookingId}: ${(error as Error)?.message}${chapaErrorDetail(error)}`,
      );
      return false;
    }
  }

  /**
   * Chapa's webhook (POST /booking/chapa-webhook, user decision 2026-12-28).
   * Its body is not trusted: only merchant_reference (our booking reference)
   * is read, and Chapa's verify API decides what happened. A failed
   * verification is a 5xx, so Chapa sends the webhook again.
   */
  async chapaWebhook(
    body: unknown,
  ): Promise<{ received: true; outcome: ChapaOutcome }> {
    const raw = (body as { merchant_reference?: unknown } | null)
      ?.merchant_reference;
    const reference = typeof raw === 'string' ? raw.trim() : '';

    if (!reference || reference.length > 20) {
      this.logger.warn(
        'Chapa webhook without a usable merchant_reference; ignored',
      );
      return { received: true, outcome: 'unmatched' };
    }

    const booking = await this.prisma.booking.findUnique({
      where: { bookingReference: reference },
      select: { id: true },
    });
    if (!booking) {
      this.logger.warn(`Chapa webhook for unknown booking ${reference}`);
      return { received: true, outcome: 'unmatched' };
    }

    try {
      return {
        received: true,
        outcome: await this.settleChapaPayment(booking.id),
      };
    } catch (error) {
      this.logger.error(
        `Chapa webhook for booking ${booking.id} could not be verified: ${(error as Error)?.message}${chapaErrorDetail(error)}`,
      );
      throw new BadGatewayException('Payment could not be verified.');
    }
  }

  /**
   * Asks Chapa's verify API about a booking paid through Chapa and applies
   * the answer, as a StarPay callback would: paid (amount, currency and
   * reference must match the booking, else manual review), failed (seats
   * released, decision Q2) or still pending (nothing changes). Idempotent.
   * Throws when Chapa cannot be asked.
   */
  async settleChapaPayment(bookingId: string): Promise<ChapaOutcome> {
    const booking = await this.prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        bookingReference: true,
        status: true,
        totalAmount: true,
        payments: {
          select: { paymentMetadata: true },
          orderBy: { paymentInitiatedAt: 'desc' },
          take: 1,
        },
      },
    });
    if (!booking) return 'unmatched';
    if (gatewayOf(booking.payments[0]?.paymentMetadata) !== 'chapa') {
      return 'ignored';
    }
    if (
      booking.status === dbBookingStatus(BookingStatus.CONFIRMED) ||
      booking.status === dbBookingStatus(BookingStatus.COMPLETED)
    ) {
      return 'already_confirmed';
    }

    // Outside any transaction: never hold a row lock across a gateway call.
    const verification = await this.chapa.verifyPayment(
      booking.bookingReference,
    );
    const result = chapaResult(verification, {
      bookingReference: booking.bookingReference,
      amountCents: booking.totalAmount.mul(100).toDecimalPlaces(0).toNumber(),
    });
    if (result.kind === 'pending') return 'pending';

    const outbox: OutboxItem[] = [];
    const outcome = await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<LockedBooking[]>`
        SELECT id, status::text AS status, "tripId"
        FROM bookings
        WHERE id = ${bookingId}::uuid
        FOR UPDATE`;
      if (!locked) return 'unmatched' as const;

      if (result.kind === 'paid') {
        return this.applyPaidCallback(
          tx,
          locked,
          outbox,
          undefined,
          'chapa',
          chapaServiceFee(verification.serviceFee),
        );
      }
      if (result.kind === 'failed') {
        return this.applyFailedCallback(tx, locked, 'chapa');
      }
      await this.flagForReview(tx, locked.id, result.reason);
      return 'review_required' as const;
    }, TX_OPTIONS);

    if (outcome === 'review_required') {
      this.logger.warn(
        `Chapa payment for booking ${bookingId} flagged for manual review${result.kind === 'review' ? `: ${result.reason}` : ''}`,
      );
    }
    this.sendNotifications(outbox, `Chapa booking ${bookingId}`);
    return outcome;
  }

  /**
   * StarPay payment callback. Every callback is acknowledged and its outcome
   * recorded; nothing relies on StarPay sending it again (decision Q5).
   * Unexpected errors (for example the database being unavailable) still
   * propagate as 5xx and are logged.
   */
  async starpayCallback(data: {
    billRefNo?: string;
    status?: string;
  }): Promise<{ received: true; outcome: PaymentCallbackOutcome }> {
    const billRefNo =
      typeof data?.billRefNo === 'string' ? data.billRefNo.trim() : '';
    const status =
      typeof data?.status === 'string'
        ? data.status.trim().toUpperCase().slice(0, 50)
        : '';

    if (!billRefNo) {
      this.logger.warn(
        'Payment callback without billRefNo; needs manual review',
      );
      return { received: true, outcome: 'unmatched' };
    }

    const outbox: OutboxItem[] = [];

    let outcome: PaymentCallbackOutcome;
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        const bookings = await tx.$queryRaw<LockedBooking[]>`
          SELECT id, status::text AS status, "tripId"
          FROM bookings
          WHERE "orderNumber" = ${billRefNo}
          ORDER BY id ASC
          FOR UPDATE`;

        if (bookings.length === 0) {
          return 'unmatched';
        }

        if (bookings.length > 1) {
          for (const duplicate of bookings) {
            await this.flagForReview(
              tx,
              duplicate.id,
              `Payment callback (${status}) matched ${bookings.length} bookings with the same order number`,
            );
          }
          return 'review_required';
        }

        const booking = bookings[0];

        if (status === 'PAID') {
          return this.applyPaidCallback(tx, booking, outbox);
        }

        if (status === 'FAILED') {
          return this.applyFailedCallback(tx, booking);
        }

        await this.flagForReview(
          tx,
          booking.id,
          `Unrecognised payment status "${status}"`,
        );
        return 'review_required';
      }, TX_OPTIONS);
    } catch (error) {
      this.logger.error(
        `Payment callback for order ${billRefNo} failed: ${(error as Error)?.message}`,
      );
      throw error;
    }

    if (outcome === 'unmatched') {
      this.logger.warn(
        `Payment callback (${status}) for unknown order ${billRefNo}; needs manual review`,
      );
    } else if (outcome === 'review_required') {
      this.logger.warn(
        `Payment callback (${status}) for order ${billRefNo} flagged for manual review`,
      );
    }

    // Side effects only after the transaction has committed.
    this.sendNotifications(outbox, `order ${billRefNo}`);

    return { received: true, outcome };
  }

  /**
   * Sends the confirmation SMS its transaction recorded (F44), after commit.
   * Never throws (F09); one not accepted is retried by the scheduler.
   */
  private sendNotifications(outbox: OutboxItem[], label: string): void {
    void deliverQueued(this.prisma, outbox).then((sent) => {
      if (sent < outbox.length) {
        this.logger.error(
          `Confirmation SMS failed for ${label}; it will be retried`,
        );
      }
    });
  }

  // ---------------------------------------------------------
  // Payment callback helpers (run inside the callback transaction, with the
  // booking row already locked).
  // ---------------------------------------------------------

  private async applyPaidCallback(
    tx: Tx,
    booking: LockedBooking,
    outbox: OutboxItem[],
    // F51: a cash sale is confirmed by the sales person, not the gateway
    cashSale?: SalesContext,
    gateway: PaymentGateway = 'starpay',
    // The fee the gateway reports it took (Chapa verify `service_fee`), kept
    // on the payment for reconciliation; not part of any booking amount.
    gatewayFee?: Prisma.Decimal,
  ): Promise<PaymentCallbackOutcome> {
    const notifications: PendingNotification[] = [];
    // Idempotent: a repeated PAID callback changes nothing and sends nothing.
    // `completed` is how paid bookings were stored before this fix.
    if (
      booking.status === BookingStatus.CONFIRMED ||
      booking.status === BookingStatus.COMPLETED
    ) {
      return 'already_confirmed';
    }

    if (booking.status !== BookingStatus.PENDING) {
      // Expired or cancelled: its seats may have been resold. Never revive it
      // (decision Q4: manual review).
      await this.flagForReview(
        tx,
        booking.id,
        `Payment received for ${booking.status} booking`,
      );
      return 'review_required';
    }

    const trip = await tx.trip.findUnique({
      where: { id: booking.tripId },
      select: {
        id: true,
        status: true,
        companyId: true,
        company: { select: { commissionType: true, commissionValue: true } },
      },
    });
    const tripStatus = trip?.status as string as TripStatus | undefined;

    if (
      !trip ||
      tripStatus === TripStatus.CANCELLED ||
      tripStatus === TripStatus.COMPLETED
    ) {
      await this.flagForReview(
        tx,
        booking.id,
        `Payment received but the trip is ${trip ? tripStatus : 'missing'}`,
      );
      return 'review_required';
    }

    const bookingPassengers = await tx.bookingPassenger.findMany({
      where: { bookingId: booking.id },
      include: { passenger: true },
      orderBy: { id: 'asc' },
    });

    const seatIds = bookingPassengers.map((item) => item.tripSeatId);

    // Locks only seats that are on the booking's own trip.
    const seats = await this.seatInventory.lockBookingSeats(
      tx,
      booking.tripId,
      seatIds,
    );

    const problem = this.findConfirmationProblem(
      booking,
      bookingPassengers,
      seats,
    );

    if (problem) {
      await this.flagForReview(tx, booking.id, problem);
      return 'review_required';
    }

    // HELD → BOOKED for exactly these seats of this trip owned by this booking.
    await this.seatInventory.confirmSeats(
      tx,
      booking.tripId,
      seatIds,
      booking.id,
    );

    await this.transitionBooking(
      tx,
      booking.id,
      [BookingStatus.PENDING],
      BookingStatus.CONFIRMED,
      { paymentTime: new Date() },
    );

    await this.closePayment(tx, booking.id, DbPaymentStatus.completed, {
      paymentCompletedAt: new Date(),
      ...(gatewayFee ? { gatewayFee } : {}),
    });

    await this.recordCommission(
      tx,
      booking.id,
      {
        type: trip.company.commissionType,
        value: trip.company.commissionValue,
      },
      bookingPassengers,
    );

    // F51: the gateway's PAID callback (no signed-in user), or a cash sale.
    await recordAudit(
      tx,
      cashSale
        ? {
            actor: { userId: cashSale.salesUserId, role: ROLE.SALES },
            action: 'booking.cash_sale',
            entityType: 'booking',
            entityId: booking.id,
            companyId: trip.companyId,
            details: { seats: bookingPassengers.length },
          }
        : {
            actor: null,
            action: 'payment.confirmed',
            entityType: 'booking',
            entityId: booking.id,
            companyId: trip.companyId,
            details: { gateway, seats: bookingPassengers.length },
          },
    );

    const {
      bookingReference,
      contactPhone,
      contactName,
      bookingType,
      trip: confirmedTrip,
    } = await tx.booking.findUniqueOrThrow({
      where: { id: booking.id },
      select: {
        bookingReference: true,
        contactPhone: true,
        contactName: true,
        bookingType: true,
        trip: {
          select: {
            company: { select: { name: true } },
            originCity: { select: { cityName: true } },
            destinationCity: { select: { cityName: true } },
          },
        },
      },
    });
    // F28 (PB07): a proxy passenger is told who booked for them.
    const isProxy = bookingType === DbBookingType.proxy;
    const bookedBy =
      isProxy && contactName ? `. Booked by ${contactName}.` : '';

    // F04 / Q9: every passenger gets their own six-digit number from a
    // cryptographic source, unique within the trip. The trip row lock (already
    // held since confirmSeats updated the counters) makes concurrent
    // confirmations on the same trip run this part one at a time, so each one
    // sees the numbers the others issued. The unique index
    // ("tripId", "ticketNumber") is the backstop.
    await tx.$queryRaw`SELECT id FROM trips WHERE id = ${booking.tripId}::uuid FOR UPDATE`;
    const issued = await tx.bookingPassenger.findMany({
      where: { tripId: booking.tripId, ticketNumber: { not: null } },
      select: { ticketNumber: true },
    });
    const ticketNumbers = pickTicketNumbers(
      bookingPassengers.length,
      new Set(issued.map((row) => row.ticketNumber as string)),
      drawTicketNumber,
    );

    for (const [i, bookingPassenger] of bookingPassengers.entries()) {
      const ticketNumber = ticketNumbers[i];

      await tx.bookingPassenger.update({
        where: { id: bookingPassenger.id },
        // F30: and its own QR credential
        data: { ticketNumber, boardingToken: drawBoardingToken() },
      });

      // F26: a passenger without a phone of their own is told through the
      // booking's contact phone.
      const phone =
        bookingPassenger.passenger.phoneNumber?.trim() || contactPhone;
      if (!phone) {
        this.logger.warn(
          `Booking ${booking.id}: no phone number for a passenger; no SMS sent`,
        );
        continue;
      }

      notifications.push({
        phone,
        message: `Dear ${bookingPassenger.passenger.fullName}. Booking ref. = ${bookingReference}. Ticket no. = ${ticketNumber} and seat no. = ${bookingPassenger.seatNumber}${bookedBy}`,
      });
    }

    // F28 (PB08): the proxy booker gets one confirmation, without the
    // passengers' ticket numbers.
    if (isProxy && contactPhone) {
      const seatList = bookingPassengers
        .map((p) => p.seatNumber)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .join(', ');
      notifications.push({
        phone: contactPhone,
        message: `Your booking ${bookingReference} is confirmed: ${bookingPassengers.length} seat(s) (${seatList}) with ${confirmedTrip.company.name}, ${confirmedTrip.originCity.cityName} -> ${confirmedTrip.destinationCity.cityName}. Each passenger gets their ticket by SMS.`,
      });
    }

    // F44: recorded with the confirmation; sent after commit.
    outbox.push(
      ...(await queueSms(
        tx,
        notifications.map((n) => ({
          ...n,
          kind: 'booking' as const,
          bookingId: booking.id,
          tripId: booking.tripId,
        })),
      )),
    );

    return 'confirmed';
  }

  private async applyFailedCallback(
    tx: Tx,
    booking: LockedBooking,
    gateway: PaymentGateway = 'starpay',
  ): Promise<PaymentCallbackOutcome> {
    if (booking.status !== BookingStatus.PENDING) {
      return 'ignored';
    }

    // Decision Q2: release the seats immediately.
    await this.releaseBookingHold(
      tx,
      booking,
      BookingStatus.CANCELLED,
      'Payment failed',
      DbPaymentStatus.failed,
    );
    const trip = await tx.trip.findUnique({
      where: { id: booking.tripId },
      select: { companyId: true },
    });
    await recordAudit(tx, {
      actor: null,
      action: 'payment.failed',
      entityType: 'booking',
      entityId: booking.id,
      companyId: trip?.companyId,
      details: { gateway },
    });

    return 'payment_failed';
  }

  /**
   * Returns why the booking's seats cannot be confirmed, or null if they can.
   * Never "repairs" a mismatch by confirming only some seats.
   */
  private findConfirmationProblem(
    booking: LockedBooking,
    bookingPassengers: { tripSeatId: string; seatNumber: string }[],
    lockedSeats: LockedSeat[],
  ): string | null {
    if (bookingPassengers.length === 0) {
      return 'Payment received for a booking with no passengers';
    }

    const seatIds = bookingPassengers.map((item) => item.tripSeatId);
    if (new Set(seatIds).size !== seatIds.length) {
      return 'Booking references the same seat more than once';
    }

    const seatsById = new Map(lockedSeats.map((seat) => [seat.id, seat]));

    for (const item of bookingPassengers) {
      const seat = seatsById.get(item.tripSeatId);

      if (!seat) {
        return `Seat ${item.seatNumber} is not on the booking's trip`;
      }

      if (seat.seatNumber !== item.seatNumber) {
        return `Seat number mismatch for seat ${item.seatNumber}`;
      }

      if (seat.status !== TripSeatStatus.HELD) {
        return `Seat ${item.seatNumber} is no longer held (status ${seat.status})`;
      }

      if (seat.bookingId && seat.bookingId !== booking.id) {
        return `Seat ${item.seatNumber} is held by another booking`;
      }
    }

    return null;
  }

  // ---------------------------------------------------------
  // Shared booking-state helpers
  // ---------------------------------------------------------

  /**
   * Releases a PENDING booking's held seats on its own trip and moves the
   * booking to `to`. The caller must hold the booking row lock. Seats that are
   * no longer held by the booking are left untouched and logged. Its pending
   * payment row ends as `paymentStatus` (F26).
   */
  /** Also used by BookingCancellationService for unpaid bookings (F29). */
  async releaseBookingHold(
    tx: Tx,
    booking: LockedBooking,
    to: BookingStatus.EXPIRED | BookingStatus.CANCELLED,
    reason: string,
    paymentStatus: ClosedPaymentStatus,
  ): Promise<void> {
    const bookingPassengers = await tx.bookingPassenger.findMany({
      where: { bookingId: booking.id },
      select: { id: true, tripSeatId: true },
    });

    const seatIds = bookingPassengers.map((item) => item.tripSeatId);

    const released = await this.seatInventory.releaseSeats(
      tx,
      booking.tripId,
      seatIds,
      booking.id,
      TripSeatStatus.HELD,
      false,
    );

    if (released !== seatIds.length) {
      this.logger.warn(
        `Booking ${booking.id}: released ${released} of ${seatIds.length} held seats; the rest were not held by this booking`,
      );
    }

    await this.transitionBooking(tx, booking.id, [BookingStatus.PENDING], to, {
      cancellationTime: new Date(),
      cancellationReason: reason,
    });

    await this.closePayment(tx, booking.id, paymentStatus, {
      failureDetails: { reason },
      ...(paymentStatus === DbPaymentStatus.failed
        ? { paymentFailedAt: new Date() }
        : {}),
    });
  }

  /**
   * Moves the booking's pending payment row to its final status (F26). Only a
   * pending row changes, so a repeated call does nothing; bookings made before
   * F26 have no payment row and are left as they are.
   */
  /**
   * F43 (decisions 2026-12-21): the company's commission, recorded when the
   * booking is paid: the company's setting at that moment applied to each seat
   * fare (not the service fee). It is kept when seats are refunded. A cash
   * counter sale (F31) carries none.
   */
  private async recordCommission(
    tx: Tx,
    bookingId: string,
    setting: CommissionSetting,
    seats: {
      id: string;
      totalAmount: Prisma.Decimal;
      platformFee: Prisma.Decimal;
    }[],
  ): Promise<void> {
    const payment = await tx.payment.findFirst({
      where: { bookingId },
      orderBy: { createdAt: 'desc' },
      select: { paymentMethod: true },
    });
    const cash = payment?.paymentMethod === DbPaymentMethod.cash;

    let total = new Prisma.Decimal(0);
    for (const seat of seats) {
      const amount = cash
        ? new Prisma.Decimal(0)
        : seatCommission(seat.totalAmount.minus(seat.platformFee), setting);
      total = total.add(amount);
      await tx.bookingPassenger.update({
        where: { id: seat.id },
        data: { commissionAmount: amount },
      });
    }
    await tx.booking.update({
      where: { id: bookingId },
      data: cash
        ? {
            commissionType: null,
            commissionRate: null,
            commissionAmount: total,
          }
        : {
            commissionType: setting.type,
            commissionRate: setting.value,
            commissionAmount: total,
          },
    });
  }

  private async closePayment(
    tx: Tx,
    bookingId: string,
    status: typeof DbPaymentStatus.completed | ClosedPaymentStatus,
    fields: Prisma.PaymentUpdateManyMutationInput = {},
  ): Promise<void> {
    await tx.payment.updateMany({
      where: { bookingId, status: DbPaymentStatus.pending },
      data: { ...fields, status },
    });
  }

  /**
   * The user for the contact person (F26, user decision): the existing user
   * with this phone number, unchanged, or a new passenger user without a
   * password. Two first bookings with the same new number both end up with the
   * one user.
   */
  private async findOrCreateBooker(
    name: string,
    phone: string,
  ): Promise<{ id: string }> {
    const existing = await this.prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (existing) return existing;

    const [firstName, ...rest] = name.split(/\s+/);
    try {
      return await this.prisma.user.create({
        data: {
          firstName,
          lastName: rest.join(' '),
          phone,
          realm: Realm.PASSANGER,
          role: Role.PASSANGER,
        },
        select: { id: true },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        return this.prisma.user.findUniqueOrThrow({
          where: { phone },
          select: { id: true },
        });
      }
      throw error;
    }
  }

  /** A booking reference no booking has yet (F26). */
  private async newBookingReference(tx: Tx): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const reference = drawBookingReference();
      const taken = await tx.booking.findUnique({
        where: { bookingReference: reference },
        select: { id: true },
      });
      if (!taken) return reference;
    }
    throw new ServiceUnavailableException(
      'Could not create a booking reference. Please try again.',
    );
  }

  /**
   * Compensation when the StarPay order could not be created: release the
   * hold now instead of leaving the seats blocked until expiry. Never throws;
   * if it fails, expiry releases the seats later.
   */
  private async cancelPendingBooking(
    bookingId: string,
    reason: string,
  ): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        const [booking] = await tx.$queryRaw<LockedBooking[]>`
          SELECT id, status::text AS status, "tripId"
          FROM bookings
          WHERE id = ${bookingId}::uuid
          FOR UPDATE`;

        if (!booking || booking.status !== BookingStatus.PENDING) {
          return;
        }

        await this.releaseBookingHold(
          tx,
          booking,
          BookingStatus.CANCELLED,
          reason,
          DbPaymentStatus.cancelled,
        );
      }, TX_OPTIONS);
    } catch (error) {
      this.logger.error(
        `Could not release the hold of booking ${bookingId}: ${(error as Error)?.message}`,
      );
    }
  }

  /** Conditional state change; throws (rolling back) if the state moved. */
  private async transitionBooking(
    tx: Tx,
    bookingId: string,
    from: BookingStatus[],
    to: BookingStatus,
    fields: BookingTransitionFields = {},
  ): Promise<void> {
    const result = await tx.booking.updateMany({
      where: { id: bookingId, status: { in: from.map(dbBookingStatus) } },
      data: { status: dbBookingStatus(to), ...fields },
    });

    if (result.count !== 1) {
      throw new ConflictException(
        'Booking state changed during the operation. Nothing was saved.',
      );
    }
  }

  private async flagForReview(
    tx: Tx,
    bookingId: string,
    reason: string,
  ): Promise<void> {
    await tx.booking.updateMany({
      where: { id: bookingId },
      data: { reviewRequired: true, reviewReason: reason.slice(0, 500) },
    });
  }

  /**
   * The enabled service fee for a company: its own fee if it has one, else the
   * global fee, else none. At most one fee per scope is enabled (database index).
   */
  private async findServiceFee(companyId: string): Promise<ServiceFee | null> {
    const fees = await this.prisma.platformFee.findMany({
      where: { enabled: true, OR: [{ companyId }, { companyId: null }] },
      select: { type: true, value: true, companyId: true },
    });
    return (
      fees.find((fee) => fee.companyId === companyId) ??
      fees.find((fee) => fee.companyId === null) ??
      null
    );
  }

  /** F34: 409 with the reason when the trip cannot be booked now. */
  private assertTripBookable(trip: {
    status: string;
    departureTime: Date;
    companyStatus: string;
  }) {
    const problem = tripBookingProblem(trip);
    if (problem) throw new ConflictException(problem);
  }
}
