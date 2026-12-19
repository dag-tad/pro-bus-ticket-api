import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import Redis from 'ioredis';
import { randomInt } from 'crypto';
import { Prisma } from 'src/generated/prisma/client';
import {
  BookingStatus as DbBookingStatus,
  PaymentStatus as DbPaymentStatus,
  RefundReason,
  RefundStatus,
} from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.provider';
import { formatDecimal } from 'src/prisma/decimal';
import { BookingStatus } from 'src/enums/booking-status.enum';
import { TripSeatStatus } from 'src/enums/trip-seat-status.enum';
import { TripStatus } from 'src/enums/trip-status.enum';
import {
  normalizeEthiopianPhone,
  phoneSpellings,
} from 'src/common/ethiopian-phone';
import { ScopeActor, companyScopeOf } from 'src/common/company-scope';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { sendSMS } from 'src/util/send-message';
import { BookingService, LockedBooking } from './booking.service';
import { SeatInventoryService } from './seat-inventory.service';
import { BOOKING_REFERENCE_ALPHABET } from './booking-reference';
import { SmsCodes } from './sms-codes';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;

/**
 * BR02, used when the booking has no company policy with tiers (F29, user
 * decision): 80 % two hours or more before departure, 50 % from one to two
 * hours, nothing under one hour.
 */
export const BR02_BANDS = [
  { hoursBeforeDeparture: 2, refundPercentage: 80 },
  { hoursBeforeDeparture: 1, refundPercentage: 50 },
];

export const CANCEL_REQUEST_REPLY =
  'If the details match a booking, a code has been sent to its contact phone.';
const INVALID_CODE = 'The code is invalid or has expired.';
const REFUND_NOT_FOUND = 'Refund not found.';
const CANCELLED_BY_BOOKER = 'Cancelled by the booker';
const CANCELLED_BY_SALES =
  "Cancelled by company sales staff with the booker's code";
export const SALES_CANCEL_CODE_SENT =
  "A code has been sent to the booking's contact phone.";

type RefundRule = {
  refundPercentage: Prisma.Decimal;
  rule: 'company_policy' | 'BR02';
  tierId: string | null;
};

type Notification = { phone: string; message: string };

export type CancellationResult = {
  bookingReference: string;
  bookingStatus: string;
  cancelledSeats: string[];
  refund: {
    refundReference: string;
    status: string;
    refundPercentage: string;
    originalAmount: string;
    refundAmount: string;
    collectFrom: string;
  } | null;
};

function money(value: Prisma.Decimal): Prisma.Decimal {
  return value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

const bySeat = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });

/** RF- and 8 characters without look-alikes, like booking references. */
export function drawRefundReference(): string {
  let reference = 'RF-';
  for (let i = 0; i < 8; i++) {
    reference +=
      BOOKING_REFERENCE_ALPHABET[randomInt(BOOKING_REFERENCE_ALPHABET.length)];
  }
  return reference;
}

/**
 * The refund percentage for a cancellation `hoursLeft` hours before departure
 * (F29, user decisions): the tiers of the company policy linked to the booking
 * (the tier with the largest `hoursBeforeDeparture` not above `hoursLeft`; none
 * means no refund), or the BR02 bands when the booking has no policy tiers.
 */
export function refundRuleFor(
  hoursLeft: number,
  tiers: {
    id: string;
    hoursBeforeDeparture: Prisma.Decimal;
    refundPercentage: Prisma.Decimal;
  }[],
): RefundRule {
  if (tiers.length > 0) {
    const tier = [...tiers]
      .sort((a, b) => b.hoursBeforeDeparture.comparedTo(a.hoursBeforeDeparture))
      .find((t) => t.hoursBeforeDeparture.lte(hoursLeft));
    return {
      refundPercentage: tier
        ? new Prisma.Decimal(tier.refundPercentage)
        : new Prisma.Decimal(0),
      rule: 'company_policy',
      tierId: tier?.id ?? null,
    };
  }
  const band = BR02_BANDS.find((b) => hoursLeft >= b.hoursBeforeDeparture);
  return {
    refundPercentage: new Prisma.Decimal(band?.refundPercentage ?? 0),
    rule: 'BR02',
    tierId: null,
  };
}

/**
 * Cancellation by the booker and refunds collected at the company (audit F29,
 * user decisions):
 * - the booker cancels the whole booking or chosen seats until departure,
 *   signed in (their bookings) or with the booking reference, the contact phone
 *   and an SMS code; a passenger of a proxy booking cannot (AP03);
 * - an unpaid booking is cancelled whole, without a refund;
 * - a paid seat is refunded a percentage of its fare (the service fee is kept);
 *   StarPay has no refund API, so the refund is pending until the booker
 *   collects it from the company, whose staff record it with the refund
 *   reference, the booker's phone and an SMS code.
 */
@Injectable()
export class BookingCancellationService {
  private readonly logger = new Logger(BookingCancellationService.name);
  private readonly cancelCodes: SmsCodes;
  private readonly collectCodes: SmsCodes;
  private readonly salesCancelCodes: SmsCodes;

  constructor(
    private readonly prisma: PrismaService,
    private readonly seatInventory: SeatInventoryService,
    private readonly bookings: BookingService,
    @Inject(REDIS_CLIENT) redis: Redis,
  ) {
    this.cancelCodes = new SmsCodes(redis, 'booking:cancel');
    this.collectCodes = new SmsCodes(redis, 'refund:collect');
    this.salesCancelCodes = new SmsCodes(redis, 'booking:sales-cancel');
  }

  // ---------------------------------------------------------------- booker

  /** A signed-in booker cancels one of their own bookings. */
  async cancelOwnBooking(
    userId: string,
    reference: string,
    seats?: string[],
  ): Promise<CancellationResult> {
    const booking = await this.prisma.booking.findFirst({
      where: {
        bookingReference: normalizeReference(reference),
        bookerId: userId,
      },
      select: { id: true },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found.');
    }
    return this.cancel(booking.id, seats, 'account');
  }

  /**
   * Step 1 by reference: a code to the booking's contact phone. The reply is
   * the same whether or not the details match.
   */
  async requestCancellationCode(
    reference: string,
    phone: string,
  ): Promise<{ message: string }> {
    const ref = normalizeReference(reference);
    // One spelling per number, so 09… and +2519… share the limit.
    await this.cancelCodes.allowRequest(
      `phone:${normalizeEthiopianPhone(String(phone ?? ''))}`,
    );

    const booking = await this.findByContact(ref, phone);
    if (
      booking &&
      booking.contactPhone &&
      (booking.status === DbBookingStatus.pending ||
        booking.status === DbBookingStatus.confirmed)
    ) {
      const code = await this.cancelCodes.issue(ref);
      // sendSMS never throws (F09) and logs its own failures.
      void sendSMS(
        booking.contactPhone,
        `Your code to cancel booking ${ref} is ${code}. It expires in 5 minutes.`,
      );
    }
    return { message: CANCEL_REQUEST_REPLY };
  }

  /** Step 2 by reference: the code, then the cancellation. */
  async confirmCancellation(
    reference: string,
    phone: string,
    code: string,
    seats?: string[],
  ): Promise<CancellationResult> {
    const ref = normalizeReference(reference);
    const booking = await this.findByContact(ref, phone);
    if (!booking || !(await this.cancelCodes.consume(ref, code))) {
      throw new UnauthorizedException(INVALID_CODE);
    }
    return this.cancel(booking.id, seats, 'sms_code');
  }

  // ---------------------------------------------------------------- sales

  /**
   * F31 (SP05, user decisions): a sales person cancels a paid booking on one
   * of their company's trips once the booker gives them the code sent to the
   * booking's contact phone. Step 1: the code.
   */
  async requestSalesCancellationCode(
    seller: { userId: string; companyId: string },
    reference: string,
  ): Promise<{ message: string }> {
    const ref = normalizeReference(reference);
    // Looked up first, so a reference outside the company cannot use up the
    // cooldown of a real booking.
    const booking = await this.findSellerBooking(seller.companyId, ref);
    await this.salesCancelCodes.allowRequest(ref);
    const code = await this.salesCancelCodes.issue(ref);
    // sendSMS never throws (F09) and logs its own failures.
    void sendSMS(
      booking.contactPhone!,
      `${booking.trip.company.name} staff asked to cancel your booking ${ref}. If you agree, give them this code: ${code}. It expires in 5 minutes.`,
    );
    return { message: SALES_CANCEL_CODE_SENT };
  }

  /** Step 2: the booker's code, then the cancellation and its refund. */
  async confirmSalesCancellation(
    seller: { userId: string; companyId: string },
    reference: string,
    code: string,
    seats?: string[],
  ): Promise<CancellationResult> {
    const ref = normalizeReference(reference);
    const booking = await this.findSellerBooking(seller.companyId, ref);
    if (!(await this.salesCancelCodes.consume(ref, code))) {
      throw new UnauthorizedException(INVALID_CODE);
    }
    return this.cancel(booking.id, seats, 'sales', seller.userId);
  }

  /**
   * A booking on the company's trips (404 otherwise) that is paid and not
   * cancelled (409 otherwise).
   */
  private async findSellerBooking(companyId: string, ref: string) {
    const booking = await this.prisma.booking.findFirst({
      where: { bookingReference: ref, trip: { companyId } },
      select: {
        id: true,
        status: true,
        contactPhone: true,
        trip: { select: { company: { select: { name: true } } } },
      },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found.');
    }
    if (booking.status !== DbBookingStatus.confirmed || !booking.contactPhone) {
      throw new ConflictException(
        'Only a paid booking that is not cancelled can be cancelled here.',
      );
    }
    return booking;
  }

  // ---------------------------------------------------------------- company

  /** Refunds of the actor's company (every company for a super admin). */
  async listRefunds(
    actor: ScopeActor,
    options: { page?: number; limit?: number; status?: string },
  ) {
    const scope = companyScopeOf(actor);
    const page = options.page ?? 1;
    const limit = options.limit ?? 10;
    const status = Object.values(RefundStatus).find(
      (s) => s === options.status,
    );
    if (options.status && !status) {
      throw new BadRequestException(
        `status must be one of: ${Object.values(RefundStatus).join(', ')}`,
      );
    }
    const where: Prisma.RefundWhereInput = {
      ...(status ? { status } : {}),
      ...(scope ? { booking: { trip: { companyId: scope } } } : {}),
    };

    const [rows, totalItems] = await Promise.all([
      this.prisma.refund.findMany({
        where,
        select: refundSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.refund.count({ where }),
    ]);
    return buildPaginatedResponse(
      rows.map(toRefundResponse),
      totalItems,
      page,
      limit,
    );
  }

  /** Company staff send the booker a code to collect a pending refund. */
  async requestCollectionCode(
    actor: ScopeActor,
    reference: string,
    phone: string,
  ): Promise<{ message: string }> {
    const ref = normalizeReference(reference);
    // Look the refund up first, so staff of another company (or a wrong phone)
    // cannot use up the cooldown of a refund they cannot collect.
    const refund = await this.findCollectable(actor, ref, phone);
    await this.collectCodes.allowRequest(ref);
    const code = await this.collectCodes.issue(ref);
    void sendSMS(
      refund.booking.contactPhone!,
      `Your code to collect refund ${ref} of ${formatDecimal(refund.refundAmount)} ETB from ${refund.booking.trip.company.name} is ${code}. Give it to the staff only at the counter. It expires in 5 minutes.`,
    );
    return { message: "A code has been sent to the booker's phone." };
  }

  /** Company staff record that the booker collected the refund. */
  async markRefundPaid(
    actor: ScopeActor & { userId?: string },
    reference: string,
    phone: string,
    code: string,
  ) {
    const ref = normalizeReference(reference);
    const refund = await this.findCollectable(actor, ref, phone);
    if (!(await this.collectCodes.consume(ref, code))) {
      throw new UnauthorizedException(INVALID_CODE);
    }

    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const paid = await tx.refund.updateMany({
        where: { id: refund.id, status: RefundStatus.pending },
        data: {
          status: RefundStatus.processed,
          processedAt: now,
          approvedAt: now,
          approvedBy: actor.userId ?? null,
        },
      });
      if (paid.count !== 1) {
        throw new ConflictException('This refund has already been paid.');
      }

      // The payment is refunded once every seat is cancelled and every refund
      // of the booking is paid; partly refunded before that.
      if (refund.paymentId) {
        const [activeSeats, openRefunds] = await Promise.all([
          tx.bookingPassenger.count({
            where: { bookingId: refund.bookingId, cancelledAt: null },
          }),
          tx.refund.count({
            where: {
              bookingId: refund.bookingId,
              status: RefundStatus.pending,
            },
          }),
        ]);
        await tx.payment.updateMany({
          where: { id: refund.paymentId },
          data: {
            status:
              activeSeats === 0 && openRefunds === 0
                ? DbPaymentStatus.refunded
                : DbPaymentStatus.partially_refunded,
          },
        });
      }

      return toRefundResponse(
        await tx.refund.findUniqueOrThrow({
          where: { id: refund.id },
          select: refundSelect,
        }),
      );
    }, TX_OPTIONS);
  }

  // ---------------------------------------------------------------- shared

  private findByContact(reference: string, phone: string) {
    if (!reference || !phone || !String(phone).trim()) return null;
    return this.prisma.booking.findFirst({
      where: {
        bookingReference: reference,
        contactPhone: { in: phoneSpellings(phone) },
      },
      select: { id: true, status: true, contactPhone: true },
    });
  }

  /** A pending refund of the actor's company whose booker has this phone. */
  private async findCollectable(
    actor: ScopeActor,
    reference: string,
    phone: string,
  ) {
    const scope = companyScopeOf(actor);
    const refund = await this.prisma.refund.findFirst({
      where: {
        refundReference: reference,
        status: RefundStatus.pending,
        booking: {
          contactPhone: { in: phone ? phoneSpellings(phone) : [] },
          ...(scope ? { trip: { companyId: scope } } : {}),
        },
      },
      select: {
        id: true,
        bookingId: true,
        paymentId: true,
        refundAmount: true,
        booking: {
          select: {
            contactPhone: true,
            trip: { select: { company: { select: { name: true } } } },
          },
        },
      },
    });
    // Unknown, paid, another company's, or the wrong phone: the same 404.
    if (!refund) {
      throw new NotFoundException(REFUND_NOT_FOUND);
    }
    return refund;
  }

  private async cancel(
    bookingId: string,
    seats: string[] | undefined,
    channel: 'account' | 'sms_code' | 'sales',
    cancelledById?: string,
  ): Promise<CancellationResult> {
    const notifications: Notification[] = [];
    const reason =
      channel === 'sales' ? CANCELLED_BY_SALES : CANCELLED_BY_BOOKER;

    const result = await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<LockedBooking[]>`
        SELECT id, status::text AS status, "tripId"
        FROM bookings
        WHERE id = ${bookingId}::uuid
        FOR UPDATE`;
      if (!locked) {
        throw new NotFoundException('Booking not found.');
      }

      const booking = await tx.booking.findUniqueOrThrow({
        where: { id: bookingId },
        select: {
          bookingReference: true,
          bookerId: true,
          contactPhone: true,
          cancellationPolicyId: true,
          trip: {
            select: {
              status: true,
              departureTime: true,
              company: { select: { name: true } },
            },
          },
          passengers: {
            select: {
              id: true,
              tripSeatId: true,
              seatNumber: true,
              ticketNumber: true,
              totalAmount: true,
              platformFee: true,
              cancelledAt: true,
              isBoarded: true,
              passenger: { select: { fullName: true, phoneNumber: true } },
            },
          },
          payments: {
            where: { status: DbPaymentStatus.completed },
            select: { id: true },
            orderBy: { createdAt: 'desc' },
            take: 1,
          },
        },
      });

      const tripStatus = booking.trip.status as string as TripStatus;
      if (
        tripStatus === TripStatus.CANCELLED ||
        tripStatus === TripStatus.COMPLETED
      ) {
        throw new ConflictException(
          'The trip was cancelled or has ended; this booking can no longer be cancelled online.',
        );
      }
      const hoursLeft =
        (booking.trip.departureTime.getTime() - Date.now()) / 3_600_000;
      if (hoursLeft <= 0) {
        throw new ConflictException(
          'The trip has already departed; this booking can no longer be cancelled.',
        );
      }

      const active = booking.passengers.filter((p) => !p.cancelledAt);
      const requested =
        seats === undefined ? null : [...new Set(seats.map(String))];
      if (requested && requested.length === 0) {
        throw new BadRequestException('Choose at least one seat to cancel.');
      }
      for (const seat of requested ?? []) {
        if (!active.some((p) => p.seatNumber === seat)) {
          throw new BadRequestException(
            `Seat ${seat} is not an active seat of this booking.`,
          );
        }
      }
      const selected = requested
        ? active.filter((p) => requested.includes(p.seatNumber))
        : active;
      // F30: a passenger who has boarded keeps the seat.
      const boarded = selected
        .filter((p) => p.isBoarded)
        .map((p) => p.seatNumber)
        .sort(bySeat);
      if (boarded.length > 0) {
        throw new ConflictException(
          `Already boarded: seat(s) ${boarded.join(', ')}. A boarded seat can no longer be cancelled.`,
        );
      }
      const cancelledSeats = selected.map((p) => p.seatNumber).sort(bySeat);

      // Unpaid: the whole booking, no refund.
      if (locked.status === BookingStatus.PENDING) {
        if (selected.length !== active.length) {
          throw new BadRequestException(
            'An unpaid booking can only be cancelled as a whole.',
          );
        }
        await this.bookings.releaseBookingHold(
          tx,
          locked,
          BookingStatus.CANCELLED,
          CANCELLED_BY_BOOKER,
          DbPaymentStatus.cancelled,
        );
        return {
          bookingReference: booking.bookingReference,
          bookingStatus: BookingStatus.CANCELLED as string,
          cancelledSeats,
          refund: null,
        };
      }

      if (locked.status !== BookingStatus.CONFIRMED) {
        throw new ConflictException(
          locked.status === BookingStatus.CANCELLED ||
            locked.status === BookingStatus.EXPIRED
            ? 'This booking is already cancelled.'
            : 'This booking can no longer be cancelled.',
        );
      }
      if (selected.length === 0) {
        throw new ConflictException(
          'Every seat of this booking is already cancelled.',
        );
      }
      if (!booking.bookerId) {
        throw new ConflictException(
          'This booking has no booker on record; please contact the company.',
        );
      }

      // Refund: a percentage of each seat's fare; the service fee is kept.
      const tiers = booking.cancellationPolicyId
        ? await tx.cancellationPolicyTier.findMany({
            where: { policy_tier_id: booking.cancellationPolicyId },
            select: {
              id: true,
              hoursBeforeDeparture: true,
              refundPercentage: true,
            },
          })
        : [];
      const rule = refundRuleFor(hoursLeft, tiers);
      let originalAmount = new Prisma.Decimal(0);
      let refundAmount = new Prisma.Decimal(0);
      for (const p of selected) {
        originalAmount = originalAmount.plus(p.totalAmount);
        refundAmount = refundAmount.plus(
          money(
            p.totalAmount
              .minus(p.platformFee)
              .times(rule.refundPercentage)
              .div(100),
          ),
        );
      }

      const released = await this.seatInventory.releaseSeats(
        tx,
        locked.tripId,
        selected.map((p) => p.tripSeatId),
        locked.id,
        TripSeatStatus.BOOKED,
        false,
      );
      if (released !== selected.length) {
        this.logger.warn(
          `Booking ${locked.id}: released ${released} of ${selected.length} booked seats; the rest were not booked by this booking`,
        );
      }

      const now = new Date();
      const nothingDue = refundAmount.isZero();
      const refund = await tx.refund.create({
        data: {
          refundReference: await this.newRefundReference(tx),
          paymentId: booking.payments[0]?.id ?? null,
          bookingId: locked.id,
          requestedById: booking.bookerId,
          reason: RefundReason.cancellation,
          reasonDescription: reason,
          originalAmount,
          refundAmount,
          platformFeeRefunded: 0,
          // Nothing to hand over: closed at once.
          status: nothingDue ? RefundStatus.processed : RefundStatus.pending,
          processedAt: nothingDue ? now : null,
          metadata: {
            seats: cancelledSeats,
            hoursBeforeDeparture: Math.round(hoursLeft * 100) / 100,
            refundPercentage: rule.refundPercentage.toString(),
            rule: rule.rule,
            tierId: rule.tierId,
            channel,
            // F31: the sales person who cancelled
            ...(cancelledById ? { cancelledById } : {}),
          },
        },
        select: { id: true, refundReference: true, status: true },
      });

      const marked = await tx.bookingPassenger.updateMany({
        where: {
          id: { in: selected.map((p) => p.id) },
          cancelledAt: null,
          isBoarded: false,
        },
        data: { cancelledAt: now, refundId: refund.id },
      });
      if (marked.count !== selected.length) {
        throw new ConflictException(
          'Booking state changed during the operation. Nothing was saved.',
        );
      }

      const allCancelled = selected.length === active.length;
      if (allCancelled) {
        const moved = await tx.booking.updateMany({
          where: { id: locked.id, status: DbBookingStatus.confirmed },
          data: {
            status: DbBookingStatus.cancelled,
            cancellationTime: now,
            cancellationReason: reason,
          },
        });
        if (moved.count !== 1) {
          throw new ConflictException(
            'Booking state changed during the operation. Nothing was saved.',
          );
        }
      }

      // SMS after commit: the booker (contact phone) gets the refund details;
      // passengers with a phone of their own learn their ticket is cancelled.
      const company = booking.trip.company.name;
      if (booking.contactPhone) {
        notifications.push({
          phone: booking.contactPhone,
          message: nothingDue
            ? `Booking ${booking.bookingReference}: seat(s) ${cancelledSeats.join(', ')} cancelled. No refund is due under the cancellation policy.`
            : `Booking ${booking.bookingReference}: seat(s) ${cancelledSeats.join(', ')} cancelled. Refund ${formatDecimal(refundAmount)} ETB: collect it from ${company} with refund ref. ${refund.refundReference} and this phone.`,
        });
      }
      for (const p of selected) {
        const own = p.passenger.phoneNumber?.trim();
        if (own && own !== booking.contactPhone) {
          notifications.push({
            phone: own,
            message: `Dear ${p.passenger.fullName}. Your ticket no. ${p.ticketNumber ?? '-'} for seat ${p.seatNumber} (booking ${booking.bookingReference}) has been cancelled.`,
          });
        }
      }

      return {
        bookingReference: booking.bookingReference,
        bookingStatus: (allCancelled
          ? BookingStatus.CANCELLED
          : BookingStatus.CONFIRMED) as string,
        cancelledSeats,
        refund: {
          refundReference: refund.refundReference,
          status: refund.status,
          refundPercentage: rule.refundPercentage.toString(),
          originalAmount: formatDecimal(originalAmount),
          refundAmount: formatDecimal(refundAmount),
          collectFrom: company,
        },
      };
    }, TX_OPTIONS);

    for (const n of notifications) {
      void sendSMS(n.phone, n.message).then((sent) => {
        if (!sent) {
          this.logger.error(
            `Cancellation SMS failed for booking ${result.bookingReference}`,
          );
        }
      });
    }
    return result;
  }

  private async newRefundReference(
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const reference = drawRefundReference();
      const taken = await tx.refund.findUnique({
        where: { refundReference: reference },
        select: { id: true },
      });
      if (!taken) return reference;
    }
    throw new ConflictException(
      'Could not create a refund reference. Please try again.',
    );
  }
}

function normalizeReference(reference: string): string {
  return String(reference ?? '')
    .trim()
    .toUpperCase();
}

const refundSelect = {
  refundReference: true,
  status: true,
  originalAmount: true,
  refundAmount: true,
  metadata: true,
  createdAt: true,
  processedAt: true,
  booking: {
    select: {
      bookingReference: true,
      contactName: true,
      contactPhone: true,
      trip: {
        select: {
          departureTime: true,
          company: { select: { name: true } },
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
        },
      },
    },
  },
  passengers: { select: { seatNumber: true } },
} satisfies Prisma.RefundSelect;

function toRefundResponse(
  row: Prisma.RefundGetPayload<{ select: typeof refundSelect }>,
) {
  const metadata = (row.metadata ?? {}) as { refundPercentage?: string };
  return {
    refundReference: row.refundReference,
    status: row.status,
    originalAmount: formatDecimal(row.originalAmount),
    refundAmount: formatDecimal(row.refundAmount),
    refundPercentage: metadata.refundPercentage ?? null,
    createdAt: row.createdAt,
    paidAt: row.processedAt,
    seats: row.passengers.map((p) => p.seatNumber).sort(bySeat),
    booking: {
      bookingReference: row.booking.bookingReference,
      contactName: row.booking.contactName,
      contactPhone: row.booking.contactPhone,
    },
    trip: {
      company: row.booking.trip.company.name,
      origin: row.booking.trip.originCity.cityName,
      destination: row.booking.trip.destinationCity.cityName,
      departureTime: row.booking.trip.departureTime,
    },
  };
}
