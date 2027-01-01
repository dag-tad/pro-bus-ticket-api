import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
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
  TripStatus as DbTripStatus,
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
import {
  OutboxItem,
  deliverQueued,
  queueSms,
  sendAndLog,
} from 'src/notification/outbox';
import { formatDateTime } from 'src/util/format-date';
import { BookingService, LockedBooking } from './booking.service';
import { SeatInventoryService } from './seat-inventory.service';
import { BOOKING_REFERENCE_ALPHABET } from './booking-reference';
import { SmsCodes } from './sms-codes';
import { auditActor, type AuditActor, recordAudit } from 'src/audit/audit-log';
import { ROLE } from 'src/enums/role.enum';
import {
  CANCELLATION_REASONS,
  type CancellationReasonCode,
} from 'src/dto/cancel-booking.dto';
import {
  SALES_CANCELLATION_REASONS,
  type SalesCancellationReasonCode,
} from 'src/dto/sales.dto';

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

const TRIP_CANCELLED = 'Trip cancelled by the company';

export type TripCancellationResult = {
  tripId: string;
  status: string;
  cancelledAt: Date;
  reason: string | null;
  /** Unpaid bookings cancelled, their holds released. */
  unpaidBookingsCancelled: number;
  /** Paid bookings cancelled, each with a full refund to collect. */
  refunds: {
    bookingReference: string;
    refundReference: string;
    seats: string[];
    refundAmount: string;
  }[];
  refundTotal: string;
};

type Notification = { phone: string; message: string; bookingId: string };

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

/** The words of a cancel reason code: the sales list for sales staff, else the booker's. */
function reasonLabel(
  channel: 'account' | 'sms_code' | 'sales',
  why: string,
): string | null {
  const list: Record<string, string> =
    channel === 'sales' ? SALES_CANCELLATION_REASONS : CANCELLATION_REASONS;
  return list[why] ?? null;
}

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
 * What cancelling `seats` refunds under `percentage` (F29): a percentage of
 * each seat's fare, the service fee kept; after the departure moved (F40), the
 * full amount paid, service fee included.
 */
export function refundForSeats(
  seats: { totalAmount: Prisma.Decimal; platformFee: Prisma.Decimal }[],
  percentage: Prisma.Decimal,
  scheduleChanged: boolean,
): {
  originalAmount: Prisma.Decimal;
  refundAmount: Prisma.Decimal;
  feeRefunded: Prisma.Decimal;
} {
  let originalAmount = new Prisma.Decimal(0);
  let refundAmount = new Prisma.Decimal(0);
  let feeRefunded = new Prisma.Decimal(0);
  for (const p of seats) {
    originalAmount = originalAmount.plus(p.totalAmount);
    if (scheduleChanged) {
      refundAmount = refundAmount.plus(p.totalAmount);
      feeRefunded = feeRefunded.plus(p.platformFee);
      continue;
    }
    refundAmount = refundAmount.plus(
      money(p.totalAmount.minus(p.platformFee).times(percentage).div(100)),
    );
  }
  return { originalAmount, refundAmount, feeRefunded };
}

/**
 * What cancelling a whole booking now would do, without doing it: for the
 * "Confirm cancel" box of My bookings. `cancellable` false comes with the
 * reason the cancellation itself would give.
 */
export type CancellationQuote = {
  bookingReference: string;
  cancellable: boolean;
  reason: string | null;
  paid: boolean;
  seats: string[];
  refundPercentage: string | null;
  originalAmount: string;
  refundAmount: string;
  collectFrom: string;
};

/** Who cancels from My bookings: the signed-in booker, or a guest session's phone. */
export type MyCanceller =
  | { kind: 'booker'; userId: string }
  | { kind: 'guest'; phone: string };

type MyCancellationTarget = {
  bookingId: string;
  reference: string;
  /** null: the whole booking. */
  seats: string[] | null;
  sendTo: string;
  recipient: 'contact' | 'passenger';
  subject: string;
};

/** The My bookings quote, with where the cancel code will go (last 3 digits only). */
export type MyCancellationQuote = CancellationQuote & {
  codeRecipient: 'contact' | 'passenger';
  codePhoneEnding: string;
};

/** The sales cancellation preview: the quote, with what the seller needs to see. */
export type SalesCancellationPreview = CancellationQuote & {
  status: string;
  customerName: string | null;
  contactPhoneEnding: string | null;
  trip: {
    origin: string;
    destination: string;
    departureTime: Date;
    busNumber: string;
  };
  passengers: {
    seat: string;
    passengerName: string | null;
    fare: string;
    cancelled: boolean;
    boarded: boolean;
  }[];
};

/**
 * Cancellation by the booker and refunds collected at the company (audit F29,
 * user decisions):
 * - the booker cancels the whole booking or chosen seats until departure,
 *   signed in (their bookings) or with the booking reference, the contact phone
 *   and an SMS code; a passenger of a proxy booking cannot (AP03);
 * - an unpaid booking is cancelled whole, without a refund;
 * - a paid seat is refunded a percentage of its fare (the service fee is kept);
 *   after the trip departure moved by an hour or more (F40), the full amount
 *   paid, service fee included;
 * - a company cancelling its trip (F40) cancels every booking: unpaid ones
 *   without a refund, paid ones with the full amount paid refunded;
 * - StarPay has no refund API, so the refund is pending until the booker
 *   collects it from the company, whose staff record it with the refund
 *   reference, the booker's phone and an SMS code.
 */
@Injectable()
export class BookingCancellationService {
  private readonly logger = new Logger(BookingCancellationService.name);
  private readonly cancelCodes: SmsCodes;
  private readonly collectCodes: SmsCodes;
  private readonly salesCancelCodes: SmsCodes;
  private readonly myCancelCodes: SmsCodes;

  constructor(
    private readonly prisma: PrismaService,
    private readonly seatInventory: SeatInventoryService,
    private readonly bookings: BookingService,
    @Inject(REDIS_CLIENT) redis: Redis,
  ) {
    this.cancelCodes = new SmsCodes(redis, 'booking:cancel');
    this.collectCodes = new SmsCodes(redis, 'refund:collect');
    this.salesCancelCodes = new SmsCodes(redis, 'booking:sales-cancel');
    this.myCancelCodes = new SmsCodes(redis, 'booking:my-cancel');
  }

  // ---------------------------------------------------------------- booker

  /** A signed-in booker cancels one of their own bookings. */
  async cancelOwnBooking(
    userId: string,
    reference: string,
    seats?: string[],
    why?: CancellationReasonCode,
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
    return this.cancel(
      booking.id,
      seats,
      'account',
      undefined,
      { userId },
      why,
    );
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
      // Never throws (F09); recorded without the code (F44).
      void sendAndLog(
        this.prisma,
        'code',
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

  // ------------------------------------------- My bookings, with an SMS code

  /**
   * What a My bookings caller may cancel, and where its code goes (user
   * decisions 2026-12-31):
   * - the booker (signed in, or a guest session on the contact phone) may
   *   cancel the whole booking or chosen seats;
   * - a passenger (a guest session on their own phone) may cancel only their
   *   own seats;
   * - the code goes to the booking's contact phone, except one seat of a
   *   booking with several passengers: to that passenger's phone when it has
   *   one; a passenger's own cancellation: to their phone.
   */
  private async resolveMyCancellation(
    caller: MyCanceller,
    reference: string,
    seats?: string[],
  ): Promise<MyCancellationTarget> {
    const ref = normalizeReference(reference);
    const phones =
      caller.kind === 'guest' ? phoneSpellings(String(caller.phone ?? '')) : [];
    const booking = await this.prisma.booking.findFirst({
      where:
        caller.kind === 'booker'
          ? { bookingReference: ref, bookerId: caller.userId }
          : {
              bookingReference: ref,
              OR: [
                { contactPhone: { in: phones } },
                {
                  passengers: {
                    some: { passenger: { phoneNumber: { in: phones } } },
                  },
                },
              ],
            },
      select: {
        id: true,
        bookingReference: true,
        contactPhone: true,
        booker: { select: { phone: true } },
        passengers: {
          select: {
            seatNumber: true,
            cancelledAt: true,
            passenger: { select: { phoneNumber: true } },
          },
        },
      },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found.');
    }

    const isContact =
      caller.kind === 'booker' ||
      (!!booking.contactPhone && phones.includes(booking.contactPhone));
    const active = booking.passengers.filter((p) => !p.cancelledAt);
    const requested =
      seats === undefined ? null : [...new Set(seats.map(String))].sort(bySeat);
    if (requested && requested.length === 0) {
      throw new BadRequestException('Choose at least one seat to cancel.');
    }

    let selected: string[] | null;
    let sendTo: string | null | undefined;
    if (isContact) {
      selected = requested;
      const single =
        active.length > 1 && requested?.length === 1
          ? active.find((p) => p.seatNumber === requested[0])
          : undefined;
      sendTo =
        single?.passenger.phoneNumber?.trim() ||
        booking.contactPhone?.trim() ||
        booking.booker?.phone?.trim();
    } else {
      const own = active.filter(
        (p) =>
          !!p.passenger.phoneNumber && phones.includes(p.passenger.phoneNumber),
      );
      if (own.length === 0) {
        throw new ConflictException(
          'You have no active seat in this booking to cancel.',
        );
      }
      const ownSeats = own.map((p) => p.seatNumber).sort(bySeat);
      if (requested && requested.some((s) => !ownSeats.includes(s))) {
        throw new ForbiddenException(
          'You can cancel only your own seat. The booker can cancel the others.',
        );
      }
      selected = requested ?? ownSeats;
      sendTo = own[0]?.passenger.phoneNumber?.trim();
    }
    if (!sendTo) {
      throw new ConflictException(
        'This booking has no phone on record for a code; please contact the company.',
      );
    }
    return {
      bookingId: booking.id,
      reference: booking.bookingReference,
      seats: selected,
      sendTo,
      recipient:
        normalizeEthiopianPhone(sendTo) ===
        normalizeEthiopianPhone(booking.contactPhone ?? '')
          ? 'contact'
          : 'passenger',
      // A code is good only for the seats it was sent for.
      subject: `${booking.id}:${selected ? selected.join(',') : 'all'}`,
    };
  }

  /** My bookings: the refund preview of the seats the caller would cancel. */
  async quoteMyCancellation(
    caller: MyCanceller,
    reference: string,
    seats?: string[],
  ): Promise<MyCancellationQuote> {
    const target = await this.resolveMyCancellation(caller, reference, seats);
    return {
      ...(await this.quote(target.bookingId, target.seats ?? undefined)),
      codeRecipient: target.recipient,
      codePhoneEnding: target.sendTo.replace(/\D/g, '').slice(-3),
    };
  }

  /** My bookings, step 1: a code for these seats, by SMS. */
  async requestMyCancellationCode(
    caller: MyCanceller,
    reference: string,
    seats?: string[],
  ): Promise<{
    message: string;
    recipient: 'contact' | 'passenger';
    phoneEnding: string;
    expiresInSeconds: number;
  }> {
    const target = await this.resolveMyCancellation(caller, reference, seats);
    // One spelling per number, so 09… and +2519… share the limits.
    await this.myCancelCodes.allowRequest(
      `phone:${normalizeEthiopianPhone(target.sendTo)}`,
    );
    const code = await this.myCancelCodes.issue(target.subject);
    const what = target.seats
      ? `seat(s) ${target.seats.join(', ')} of booking ${target.reference}`
      : `booking ${target.reference}`;
    // Never throws (F09); recorded without the code (F44).
    void sendAndLog(
      this.prisma,
      'code',
      target.sendTo,
      `Your code to cancel ${what} is ${code}. It expires in 5 minutes. Do not share it.`,
    );
    const phoneEnding = target.sendTo.replace(/\D/g, '').slice(-3);
    return {
      message: `We sent a 6-digit code to the phone ending in ${phoneEnding}.`,
      recipient: target.recipient,
      phoneEnding,
      expiresInSeconds: 300,
    };
  }

  /** My bookings, step 2: the code for exactly these seats, then the cancellation. */
  async confirmMyCancellation(
    caller: MyCanceller,
    reference: string,
    code: string,
    seats?: string[],
    why?: CancellationReasonCode,
  ): Promise<CancellationResult> {
    const target = await this.resolveMyCancellation(caller, reference, seats);
    if (!(await this.myCancelCodes.consume(target.subject, code))) {
      throw new UnauthorizedException(INVALID_CODE);
    }
    return caller.kind === 'booker'
      ? this.cancel(
          target.bookingId,
          target.seats ?? undefined,
          'account',
          undefined,
          { userId: caller.userId },
          why,
        )
      : this.cancel(
          target.bookingId,
          target.seats ?? undefined,
          'sms_code',
          undefined,
          null,
          why,
        );
  }

  /**
   * What cancelling the whole booking now would refund, with the same checks
   * and rule as `cancel`, but nothing written. The amount can still change
   * before the cancellation (a refund band passes); `cancel` decides.
   */
  private async quote(
    bookingId: string,
    // Chosen seats (My bookings); omitted means every active seat.
    only?: string[],
  ): Promise<CancellationQuote> {
    const booking = await this.prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: {
        bookingReference: true,
        status: true,
        bookerId: true,
        cancellationPolicyId: true,
        scheduleChangedAt: true,
        trip: {
          select: {
            status: true,
            departureTime: true,
            company: { select: { name: true } },
          },
        },
        passengers: {
          select: {
            seatNumber: true,
            totalAmount: true,
            platformFee: true,
            cancelledAt: true,
            isBoarded: true,
          },
        },
      },
    });
    const allActive = booking.passengers.filter((p) => !p.cancelledAt);
    const active = only
      ? allActive.filter((p) => only.includes(p.seatNumber))
      : allActive;
    const seats = active.map((p) => p.seatNumber).sort(bySeat);
    const collectFrom = booking.trip.company.name;
    const refused = (reason: string): CancellationQuote => ({
      bookingReference: booking.bookingReference,
      cancellable: false,
      reason,
      paid: booking.status === DbBookingStatus.confirmed,
      seats,
      refundPercentage: null,
      originalAmount: '0.00',
      refundAmount: '0.00',
      collectFrom,
    });

    const tripStatus = booking.trip.status as string as TripStatus;
    if (
      tripStatus === TripStatus.CANCELLED ||
      tripStatus === TripStatus.COMPLETED
    ) {
      return refused(
        'The trip was cancelled or has ended; this booking can no longer be cancelled online.',
      );
    }
    const hoursLeft =
      (booking.trip.departureTime.getTime() - Date.now()) / 3_600_000;
    if (hoursLeft <= 0) {
      return refused(
        'The trip has already departed; this booking can no longer be cancelled.',
      );
    }
    const unknown = (only ?? []).filter(
      (s) => !allActive.some((p) => p.seatNumber === s),
    );
    if (unknown.length > 0) {
      return refused(
        `Seat ${unknown.join(', ')} is not an active seat of this booking.`,
      );
    }
    const boarded = active.filter((p) => p.isBoarded);
    if (boarded.length > 0) {
      return refused(
        `Already boarded: seat(s) ${boarded
          .map((p) => p.seatNumber)
          .sort(bySeat)
          .join(', ')}. A boarded seat can no longer be cancelled.`,
      );
    }
    if (booking.status === DbBookingStatus.pending) {
      return {
        ...refused(''),
        cancellable: true,
        reason: null,
        paid: false,
      };
    }
    if (booking.status !== DbBookingStatus.confirmed) {
      return refused(
        booking.status === DbBookingStatus.cancelled ||
          booking.status === DbBookingStatus.expired
          ? 'This booking is already cancelled.'
          : 'This booking can no longer be cancelled.',
      );
    }
    if (active.length === 0) {
      return refused('Every seat of this booking is already cancelled.');
    }
    if (!booking.bookerId) {
      return refused(
        'This booking has no booker on record; please contact the company.',
      );
    }

    const scheduleChanged = booking.scheduleChangedAt !== null;
    const rule = await this.refundRule(
      this.prisma,
      booking.cancellationPolicyId,
      scheduleChanged,
      hoursLeft,
    );
    const { originalAmount, refundAmount } = refundForSeats(
      active,
      rule.refundPercentage,
      scheduleChanged,
    );
    return {
      bookingReference: booking.bookingReference,
      cancellable: true,
      reason: null,
      paid: true,
      seats,
      refundPercentage: rule.refundPercentage.toString(),
      originalAmount: formatDecimal(originalAmount),
      refundAmount: formatDecimal(refundAmount),
      collectFrom,
    };
  }

  /**
   * The refund rule of a booking cancelled `hoursLeft` hours before departure:
   * its company policy tiers or BR02; 100 % after a schedule change (F40).
   */
  private async refundRule(
    db: Prisma.TransactionClient,
    cancellationPolicyId: string | null,
    scheduleChanged: boolean,
    hoursLeft: number,
  ): Promise<
    Omit<RefundRule, 'rule'> & {
      rule: RefundRule['rule'] | 'schedule_change';
    }
  > {
    if (scheduleChanged) {
      return {
        refundPercentage: new Prisma.Decimal(100),
        rule: 'schedule_change',
        tierId: null,
      };
    }
    const tiers = cancellationPolicyId
      ? await db.cancellationPolicyTier.findMany({
          where: { policy_tier_id: cancellationPolicyId },
          select: {
            id: true,
            hoursBeforeDeparture: true,
            refundPercentage: true,
          },
        })
      : [];
    return refundRuleFor(hoursLeft, tiers);
  }

  // ---------------------------------------------------------------- sales

  /**
   * F31 (SP05, user decisions): a sales person cancels a paid booking on one
   * of their company's trips once the booker gives them the code sent to the
   * booking's contact phone. Step 1: the code.
   */
  async requestSalesCancellationCode(
    seller: { userId: string; companyId: string; role?: string },
    reference: string,
  ): Promise<{ message: string }> {
    const ref = normalizeReference(reference);
    // Looked up first, so a reference outside the company cannot use up the
    // cooldown of a real booking.
    const booking = await this.findSellerBooking(seller.companyId, ref);
    await this.salesCancelCodes.allowRequest(ref);
    const code = await this.salesCancelCodes.issue(ref);
    // Staff-initiated (user decision 2027-01-01): who asked the customer for a
    // cancel code, without the phone or the code.
    await recordAudit(this.prisma, {
      actor: { userId: seller.userId, role: seller.role ?? ROLE.SALES },
      action: 'booking.cancel_code_requested',
      entityType: 'booking',
      entityId: booking.id,
      companyId: seller.companyId,
      details: { channel: 'sales' },
    });
    // Never throws (F09); recorded without the code (F44).
    void sendAndLog(
      this.prisma,
      'code',
      booking.contactPhone!,
      `${booking.trip.company.name} staff asked to cancel your booking ${ref}. If you agree, give them this code: ${code}. It expires in 5 minutes.`,
    );
    return { message: SALES_CANCEL_CODE_SENT };
  }

  /**
   * What the sales person sees before asking for the code (decisions
   * 2026-12-29): the booking on one of their company's trips, its active seats
   * with the passenger names, the refund of cancelling it whole now, and the
   * last digits of the contact phone the code goes to. Nothing is changed.
   */
  async quoteSalesCancellation(
    seller: { companyId: string },
    reference: string,
    // Chosen seats (mobile, 2027-01-01); omitted means every active seat.
    seats?: string[],
  ): Promise<SalesCancellationPreview> {
    const ref = normalizeReference(reference);
    const booking = await this.prisma.booking.findFirst({
      where: { bookingReference: ref, trip: { companyId: seller.companyId } },
      select: {
        id: true,
        status: true,
        contactName: true,
        contactPhone: true,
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
            cancelledAt: true,
            isBoarded: true,
            totalAmount: true,
            platformFee: true,
            passenger: { select: { fullName: true } },
          },
        },
      },
    });
    if (!booking) {
      throw new NotFoundException('Booking not found.');
    }
    const quote = await this.quote(
      booking.id,
      seats ? [...new Set(seats)] : undefined,
    );
    // Only a paid booking can be cancelled here (findSellerBooking).
    const notPaid =
      booking.status === DbBookingStatus.pending
        ? 'This booking is not paid yet. An unpaid booking is released when its payment time ends.'
        : null;
    return {
      ...quote,
      cancellable: quote.cancellable && !notPaid && !!booking.contactPhone,
      reason:
        quote.reason ??
        notPaid ??
        (booking.contactPhone ? null : 'This booking has no contact phone.'),
      status: booking.status,
      customerName: booking.contactName,
      contactPhoneEnding: booking.contactPhone?.slice(-3) ?? null,
      trip: {
        origin: booking.trip.originCity.cityName,
        destination: booking.trip.destinationCity.cityName,
        departureTime: booking.trip.departureTime,
        busNumber: booking.trip.bus.busNumber,
      },
      passengers: booking.passengers
        .map((p) => ({
          seat: p.seatNumber,
          passengerName: p.passenger.fullName,
          fare: formatDecimal(p.totalAmount.minus(p.platformFee)),
          cancelled: p.cancelledAt !== null,
          boarded: p.isBoarded,
        }))
        .sort((a, b) => bySeat(a.seat, b.seat)),
    };
  }

  /** Step 2: the booker's code, then the cancellation and its refund. */
  async confirmSalesCancellation(
    seller: { userId: string; companyId: string },
    reference: string,
    code: string,
    seats?: string[],
    // Why the seller cancels (mobile always sends it; 2027-01-01).
    why?: SalesCancellationReasonCode,
  ): Promise<CancellationResult> {
    const ref = normalizeReference(reference);
    const booking = await this.findSellerBooking(seller.companyId, ref);
    if (!(await this.salesCancelCodes.consume(ref, code))) {
      throw new UnauthorizedException(INVALID_CODE);
    }
    return this.cancel(
      booking.id,
      seats,
      'sales',
      seller.userId,
      { userId: seller.userId, role: ROLE.SALES },
      why,
    );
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
    void sendAndLog(
      this.prisma,
      'code',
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

      const paidRefund = await tx.refund.findUniqueOrThrow({
        where: { id: refund.id },
        select: refundSelect,
      });
      const owner = await tx.booking.findUniqueOrThrow({
        where: { id: refund.bookingId },
        select: { trip: { select: { companyId: true } } },
      });
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'refund.paid',
        entityType: 'refund',
        entityId: refund.id,
        companyId: owner.trip.companyId,
        details: {
          bookingId: refund.bookingId,
          refundAmount: formatDecimal(paidRefund.refundAmount),
        },
      });
      return toRefundResponse(paidRefund);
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
    // F51: who cancelled; null when the booker confirmed with an SMS code
    actor: AuditActor | null = null,
    // The booker's own reason, optional (My bookings, 2026-12-31), or the
    // sales person's (mobile Cancel Booking, 2027-01-01)
    why?: CancellationReasonCode | SalesCancellationReasonCode,
  ): Promise<CancellationResult> {
    const notifications: Notification[] = [];
    let outbox: OutboxItem[] = [];
    const who = channel === 'sales' ? CANCELLED_BY_SALES : CANCELLED_BY_BOOKER;
    // "Cancelled by the booker: Change of travel plans", like a trip's
    // "Trip cancelled by the company: <reason>".
    const label = why ? reasonLabel(channel, why) : null;
    const reason = label ? `${who}: ${label}` : who;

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
          scheduleChangedAt: true,
          trip: {
            select: {
              status: true,
              departureTime: true,
              companyId: true,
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
          label ? `${CANCELLED_BY_BOOKER}: ${label}` : CANCELLED_BY_BOOKER,
          DbPaymentStatus.cancelled,
        );
        await recordAudit(tx, {
          actor,
          action: 'booking.cancelled',
          entityType: 'booking',
          entityId: locked.id,
          companyId: booking.trip.companyId,
          details: {
            channel,
            paid: false,
            seats: cancelledSeats.length,
            ...(why ? { reason: why } : {}),
          },
        });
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
      // F40: after the departure moved by an hour or more, the full amount.
      const scheduleChanged = booking.scheduleChangedAt !== null;
      const rule = await this.refundRule(
        tx,
        booking.cancellationPolicyId,
        scheduleChanged,
        hoursLeft,
      );
      const { originalAmount, refundAmount, feeRefunded } = refundForSeats(
        selected,
        rule.refundPercentage,
        scheduleChanged,
      );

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
          platformFeeRefunded: feeRefunded,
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

      await recordAudit(tx, {
        actor,
        action: 'booking.cancelled',
        entityType: 'booking',
        entityId: locked.id,
        companyId: booking.trip.companyId,
        details: {
          channel,
          paid: true,
          seats: cancelledSeats.length,
          wholeBooking: allCancelled,
          refundId: refund.id,
          refundAmount: formatDecimal(refundAmount),
          refundPercentage: rule.refundPercentage.toString(),
          ...(why ? { reason: why } : {}),
        },
      });

      // SMS after commit: the booker (contact phone) gets the refund details;
      // passengers with a phone of their own learn their ticket is cancelled.
      const company = booking.trip.company.name;
      if (booking.contactPhone) {
        notifications.push({
          bookingId: bookingId,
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
            bookingId: bookingId,
            phone: own,
            message: `Dear ${p.passenger.fullName}. Your ticket no. ${p.ticketNumber ?? '-'} for seat ${p.seatNumber} (booking ${booking.bookingReference}) has been cancelled.`,
          });
        }
      }

      // F44: recorded with the cancellation; sent after commit.
      outbox = await queueSms(
        tx,
        notifications.map((n) => ({ ...n, kind: 'cancellation' as const })),
      );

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

    void deliverQueued(this.prisma, outbox).then((sent) => {
      if (sent < outbox.length) {
        this.logger.error(
          `Cancellation SMS failed for booking ${result.bookingReference}; it will be retried`,
        );
      }
    });
    return result;
  }

  // ---------------------------------------------------------------- company

  /**
   * F40: the company cancels its trip before departure. Every booking is
   * cancelled: an unpaid one releases its hold and its payment is voided; a
   * paid one is refunded the full amount paid (service fee included), to be
   * collected from the company as in F29. The bookers and passengers with a
   * phone of their own get an SMS. Not once a passenger has boarded.
   */
  async cancelTrip(
    actor: ScopeActor & { userId?: string },
    tripId: string,
    reason?: string,
  ): Promise<TripCancellationResult> {
    const scope = companyScopeOf(actor);
    if (!actor.userId) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }
    const why = reason?.trim() ? reason.trim() : null;
    const bookingReason = why ? `${TRIP_CANCELLED}: ${why}` : TRIP_CANCELLED;
    const notifications: Notification[] = [];
    let outbox: OutboxItem[] = [];

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM trips WHERE id = ${tripId}::uuid FOR UPDATE`;
      const trip = await tx.trip.findFirst({
        where: { id: tripId, ...(scope ? { companyId: scope } : {}) },
        select: {
          id: true,
          status: true,
          departureTime: true,
          companyId: true,
          company: { select: { name: true } },
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
        },
      });
      if (!trip) {
        throw new NotFoundException('Trip not found.');
      }
      const status = trip.status as string as TripStatus;
      if (status === TripStatus.CANCELLED) {
        throw new ConflictException('This trip is already cancelled.');
      }
      if (status === TripStatus.COMPLETED) {
        throw new ConflictException('A completed trip cannot be cancelled.');
      }
      if (trip.departureTime.getTime() <= Date.now()) {
        throw new ConflictException(
          'The trip has already departed; it can no longer be cancelled.',
        );
      }

      // Locked before the boarding check: boarding locks the booking first.
      const bookings = await tx.$queryRaw<LockedBooking[]>`
        SELECT id, status::text AS status, "tripId"
        FROM bookings
        WHERE "tripId" = ${tripId}::uuid
          AND status IN ('pending', 'confirmed')
        ORDER BY id ASC
        FOR UPDATE`;
      const boarded = await tx.bookingPassenger.count({
        where: { tripId, isBoarded: true, cancelledAt: null },
      });
      if (boarded > 0) {
        throw new ConflictException(
          'Passengers have already boarded this trip; it can no longer be cancelled.',
        );
      }

      const company = trip.company.name;
      const journey = `${trip.originCity.cityName} -> ${trip.destinationCity.cityName} on ${formatDateTime(trip.departureTime)}`;
      const now = new Date();
      let unpaid = 0;
      let refundTotal = new Prisma.Decimal(0);
      const refunds: TripCancellationResult['refunds'] = [];

      for (const locked of bookings) {
        const booking = await tx.booking.findUniqueOrThrow({
          where: { id: locked.id },
          select: {
            bookingReference: true,
            contactPhone: true,
            passengers: {
              where: { cancelledAt: null },
              select: {
                id: true,
                tripSeatId: true,
                seatNumber: true,
                ticketNumber: true,
                totalAmount: true,
                platformFee: true,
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

        if (locked.status === BookingStatus.PENDING) {
          await this.bookings.releaseBookingHold(
            tx,
            locked,
            BookingStatus.CANCELLED,
            bookingReason,
            DbPaymentStatus.cancelled,
          );
          unpaid += 1;
          if (booking.contactPhone) {
            notifications.push({
              bookingId: locked.id,
              phone: booking.contactPhone,
              message: `${company} cancelled the trip ${journey}. Your unpaid booking ${booking.bookingReference} is cancelled; do not pay for it.`,
            });
          }
          continue;
        }

        const seats = booking.passengers;
        const cancelledSeats = seats.map((p) => p.seatNumber).sort(bySeat);
        const released = await this.seatInventory.releaseSeats(
          tx,
          tripId,
          seats.map((p) => p.tripSeatId),
          locked.id,
          TripSeatStatus.BOOKED,
          false,
        );
        if (released !== seats.length) {
          this.logger.warn(
            `Booking ${locked.id}: released ${released} of ${seats.length} booked seats; the rest were not booked by this booking`,
          );
        }

        let amount = new Prisma.Decimal(0);
        let fee = new Prisma.Decimal(0);
        for (const p of seats) {
          amount = amount.plus(p.totalAmount);
          fee = fee.plus(p.platformFee);
        }
        const nothingDue = amount.isZero();
        const refund = await tx.refund.create({
          data: {
            refundReference: await this.newRefundReference(tx),
            paymentId: booking.payments[0]?.id ?? null,
            bookingId: locked.id,
            requestedById: actor.userId!,
            reason: RefundReason.company_cancellation,
            reasonDescription: bookingReason,
            originalAmount: amount,
            refundAmount: amount,
            platformFeeRefunded: fee,
            status: nothingDue ? RefundStatus.processed : RefundStatus.pending,
            processedAt: nothingDue ? now : null,
            metadata: {
              seats: cancelledSeats,
              refundPercentage: '100',
              rule: 'company_cancellation',
              channel: 'company',
              cancelledById: actor.userId!,
            },
          },
          select: { id: true, refundReference: true },
        });

        if (seats.length > 0) {
          const marked = await tx.bookingPassenger.updateMany({
            where: {
              id: { in: seats.map((p) => p.id) },
              cancelledAt: null,
              isBoarded: false,
            },
            data: { cancelledAt: now, refundId: refund.id },
          });
          if (marked.count !== seats.length) {
            throw new ConflictException(
              'Booking state changed during the operation. Nothing was saved.',
            );
          }
        }
        const moved = await tx.booking.updateMany({
          where: { id: locked.id, status: DbBookingStatus.confirmed },
          data: {
            status: DbBookingStatus.cancelled,
            cancellationTime: now,
            cancellationReason: bookingReason,
          },
        });
        if (moved.count !== 1) {
          throw new ConflictException(
            'Booking state changed during the operation. Nothing was saved.',
          );
        }

        refundTotal = refundTotal.plus(amount);
        refunds.push({
          bookingReference: booking.bookingReference,
          refundReference: refund.refundReference,
          seats: cancelledSeats,
          refundAmount: formatDecimal(amount),
        });
        if (booking.contactPhone) {
          notifications.push({
            bookingId: locked.id,
            phone: booking.contactPhone,
            message: nothingDue
              ? `${company} cancelled the trip ${journey}. Booking ${booking.bookingReference} is cancelled.`
              : `${company} cancelled the trip ${journey}. Booking ${booking.bookingReference} is cancelled. Refund ${formatDecimal(amount)} ETB: collect it from ${company} with refund ref. ${refund.refundReference} and this phone.`,
          });
        }
        for (const p of seats) {
          const own = p.passenger.phoneNumber?.trim();
          if (own && own !== booking.contactPhone) {
            notifications.push({
              bookingId: locked.id,
              phone: own,
              message: `Dear ${p.passenger.fullName}. ${company} cancelled the trip ${journey}. Your ticket no. ${p.ticketNumber ?? '-'} for seat ${p.seatNumber} (booking ${booking.bookingReference}) is cancelled.`,
            });
          }
        }
      }

      // F44: recorded with the trip cancellation; sent after commit.
      outbox = await queueSms(
        tx,
        notifications.map((n) => ({
          ...n,
          kind: 'cancellation' as const,
          tripId,
        })),
      );

      await tx.trip.update({
        where: { id: tripId },
        data: {
          status: TripStatus.CANCELLED as string as DbTripStatus,
          cancelledAt: now,
          cancelledById: actor.userId!,
          cancellationReason: why,
        },
      });
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'trip.cancelled',
        entityType: 'trip',
        entityId: tripId,
        companyId: trip.companyId,
        details: {
          unpaidBookingsCancelled: unpaid,
          paidBookingsRefunded: refunds.length,
          refundTotal: formatDecimal(refundTotal),
        },
      });

      return {
        tripId,
        status: TripStatus.CANCELLED as string,
        cancelledAt: now,
        reason: why,
        unpaidBookingsCancelled: unpaid,
        refunds,
        refundTotal: formatDecimal(refundTotal),
      };
    }, TX_OPTIONS);

    void deliverQueued(this.prisma, outbox).then((sent) => {
      if (sent < outbox.length) {
        this.logger.error(
          `Trip cancellation SMS failed for trip ${tripId}; it will be retried`,
        );
      }
    });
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
