import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import Redis from 'ioredis';
import { Prisma } from 'src/generated/prisma/client';
import {
  BookingStatus as DbBookingStatus,
  BookingType as DbBookingType,
  TripStatus as DbTripStatus,
} from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { REDIS_CLIENT } from 'src/redis/redis.provider';
import {
  normalizeEthiopianPhone,
  phoneSpellings,
} from 'src/common/ethiopian-phone';
import { deliverQueued, queueSms, sendAndLog } from 'src/notification/outbox';
import { recordAudit, type AuditActor } from 'src/audit/audit-log';
import { BOOKING_REFERENCE_PATTERN } from './booking-reference';
import { formatMyBooking, myBookingSelect } from './booking.service';
import { GUEST_SESSION_TTL_S, GuestSessions } from './guest-session';
import { SmsCodes } from './sms-codes';

/** The same reply whether or not anything matched (user decision). */
export const GUEST_CODE_REPLY =
  'If bookings match these details, we sent a 6-digit code by SMS. It works for 5 minutes.';
const INVALID_CODE = 'The code is invalid or has expired.';
const ONE_KEY = 'Enter either a phone number or a booking reference, not both.';
const REFERENCE_ONLY =
  'Enter the booking reference, such as BT-7KQ2M9XA. A 6-digit ticket number cannot be used here; use the phone number instead.';

/** The most bookings a guest session lists, newest first. */
export const GUEST_BOOKINGS_LIMIT = 100;

/** A ticket SMS may be sent again once per RESEND_COOLDOWN_S, RESENDS_PER_DAY a day. */
export const RESEND_COOLDOWN_S = 600;
export const RESENDS_PER_DAY = 3;

/** How long after departure an unused ticket is valid (CLAUDE.md §7.7). */
const VALID_AFTER_DEPARTURE_MS = 2 * 60 * 60 * 1000;

/**
 * Bookings My bookings shows a guest: paid ones, whatever happened since (a
 * hold that was never paid is not a booking to them).
 */
const guestVisible: Prisma.BookingWhereInput = {
  OR: [
    {
      status: { in: [DbBookingStatus.confirmed, DbBookingStatus.completed] },
    },
    { status: DbBookingStatus.cancelled, paymentTime: { not: null } },
  ],
};

/** Bookings a phone may see: its contact bookings, and seats of its own. */
function seenBy(phones: string[]): Prisma.BookingWhereInput {
  return {
    OR: [
      { contactPhone: { in: phones } },
      { passengers: { some: { passenger: { phoneNumber: { in: phones } } } } },
    ],
  };
}

type Key =
  | { kind: 'phone'; phone: string }
  | { kind: 'ref'; reference: string };

/** A phone or a booking reference, exactly one (400 otherwise). */
function readKey(input: { phone?: string; reference?: string }): Key {
  const phone = input.phone?.trim();
  const reference = input.reference?.trim().toUpperCase();
  if (!!phone === !!reference) {
    throw new BadRequestException(ONE_KEY);
  }
  if (phone) return { kind: 'phone', phone: normalizeEthiopianPhone(phone) };
  if (!BOOKING_REFERENCE_PATTERN.test(reference!)) {
    throw new BadRequestException(REFERENCE_ONLY);
  }
  return { kind: 'ref', reference: reference! };
}

const subjectOf = (key: Key) =>
  key.kind === 'phone' ? `phone:${key.phone}` : `ref:${key.reference}`;

/**
 * My bookings (user decisions 2026-12-29):
 * - a guest proves a phone with an SMS code, asked for by phone number or by
 *   booking reference (the code then goes to the booking's contact phone); the
 *   reply never says whether anything matched, and no code is sent when
 *   nothing does;
 * - the session lists the phone's bookings: every passenger where it is the
 *   contact phone, only its own seats where it is a passenger's phone;
 * - a ticket SMS can be sent again, by the booker or by such a session.
 * Cancelling is BookingCancellationService's.
 */
@Injectable()
export class PassengerBookingsService {
  private readonly logger = new Logger(PassengerBookingsService.name);
  private readonly codes: SmsCodes;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: GuestSessions,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {
    this.codes = new SmsCodes(redis, 'booking:guest');
  }

  // ---------------------------------------------------------------- guest code

  async requestGuestCode(input: {
    phone?: string;
    reference?: string;
  }): Promise<{ message: string }> {
    const key = readKey(input);
    // Counted whether or not anything matches, so the limit tells nothing.
    await this.codes.allowRequest(subjectOf(key));

    const destination = await this.codeDestination(key);
    if (destination) {
      const code = await this.codes.issue(subjectOf(key));
      // Never throws (F09); recorded without the code (F44).
      void sendAndLog(
        this.prisma,
        'code',
        destination,
        `Your Pro-Bus code to open your bookings is ${code}. It expires in 5 minutes. Never share it.`,
      );
    }
    return { message: GUEST_CODE_REPLY };
  }

  /** Step 2: the code, then a session for the phone it was sent to. */
  async verifyGuestCode(input: {
    phone?: string;
    reference?: string;
    code: string;
  }): Promise<{ token: string; expiresAt: Date; expiresInSeconds: number }> {
    const key = readKey(input);
    if (!(await this.codes.consume(subjectOf(key), input.code))) {
      throw new UnauthorizedException(INVALID_CODE);
    }
    // The phone the code went to (a reference's contact phone, read again).
    const phone = await this.codeDestination(key);
    if (!phone) {
      throw new UnauthorizedException(INVALID_CODE);
    }
    const session = await this.sessions.create(phone);
    return { ...session, expiresInSeconds: GUEST_SESSION_TTL_S };
  }

  /** Where a code for this key goes, or null when nothing matches. */
  private async codeDestination(key: Key): Promise<string | null> {
    if (key.kind === 'phone') {
      const found = await this.prisma.booking.findFirst({
        where: { AND: [guestVisible, seenBy(phoneSpellings(key.phone))] },
        select: { id: true },
      });
      return found ? key.phone : null;
    }
    const booking = await this.prisma.booking.findFirst({
      where: { AND: [guestVisible, { bookingReference: key.reference }] },
      select: { contactPhone: true },
    });
    const phone = booking?.contactPhone?.trim();
    return phone ? normalizeEthiopianPhone(phone) : null;
  }

  // ---------------------------------------------------------------- guest list

  /**
   * The session phone's bookings, newest first (up to GUEST_BOOKINGS_LIMIT).
   * `access` says why the phone sees it: "contact" (every passenger, may
   * cancel) or "passenger" (its own seats only; the booker is named, PB07).
   */
  async listGuestBookings(phone: string) {
    const phones = phoneSpellings(phone);
    const where: Prisma.BookingWhereInput = {
      AND: [guestVisible, seenBy(phones)],
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.booking.findMany({
        where,
        select: { ...myBookingSelect, contactPhone: true, contactName: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: GUEST_BOOKINGS_LIMIT,
      }),
      this.prisma.booking.count({ where }),
    ]);

    return {
      phone: normalizeEthiopianPhone(phone),
      totalItems,
      data: rows.map((row) => {
        const booking = formatMyBooking(row);
        const isContact =
          !!row.contactPhone && phones.includes(row.contactPhone);
        return {
          ...booking,
          access: isContact ? ('contact' as const) : ('passenger' as const),
          bookedBy: isContact ? null : row.contactName,
          passengers: isContact
            ? booking.passengers
            : booking.passengers.filter(
                (p) => !!p.phone && phones.includes(p.phone),
              ),
        };
      }),
    };
  }

  async endGuestSession(token: unknown): Promise<void> {
    await this.sessions.end(token);
  }

  // ---------------------------------------------------------------- resend

  /** The signed-in booker sends a seat's ticket SMS again. */
  resendForBooker(userId: string, reference: string, seat: string) {
    return this.resend({ bookerId: userId }, null, reference, seat);
  }

  /**
   * A guest session sends a ticket SMS again: any seat of a booking whose
   * contact phone it is, or a seat of its own.
   */
  resendForGuest(phone: string, reference: string, seat: string) {
    return this.resend(seenBy(phoneSpellings(phone)), phone, reference, seat);
  }

  /**
   * Mobile sales checkout (user decision 2027-01-01): the sales person sends a
   * seat's ticket SMS again, for a sale they made on their company's trip.
   * Same checks and limits as the booker's resend; audit-logged.
   */
  resendForSeller(
    seller: { userId: string; companyId: string; role?: string },
    reference: string,
    seat: string,
  ) {
    return this.resend(
      { createdById: seller.userId, trip: { companyId: seller.companyId } },
      null,
      reference,
      seat,
      {
        actor: { userId: seller.userId, role: seller.role ?? null },
        companyId: seller.companyId,
      },
    );
  }

  private async resend(
    scope: Prisma.BookingWhereInput,
    guestPhone: string | null,
    reference: string,
    seat: string,
    audit?: { actor: AuditActor; companyId: string },
  ): Promise<{ sent: boolean; sentTo: string; message: string }> {
    const booking = await this.prisma.booking.findFirst({
      where: {
        AND: [
          scope,
          {
            bookingReference: String(reference ?? '')
              .trim()
              .toUpperCase(),
          },
        ],
      },
      select: {
        id: true,
        tripId: true,
        status: true,
        bookingReference: true,
        bookingType: true,
        contactName: true,
        contactPhone: true,
        trip: { select: { status: true, departureTime: true } },
        passengers: {
          where: { seatNumber: String(seat ?? '') },
          select: {
            id: true,
            seatNumber: true,
            ticketNumber: true,
            cancelledAt: true,
            isBoarded: true,
            passenger: { select: { fullName: true, phoneNumber: true } },
          },
        },
      },
    });
    const ticket = booking?.passengers[0];
    if (!booking || !ticket) {
      throw new NotFoundException('Booking not found.');
    }
    if (guestPhone) {
      const phones = phoneSpellings(guestPhone);
      const allowed =
        (!!booking.contactPhone && phones.includes(booking.contactPhone)) ||
        (!!ticket.passenger.phoneNumber &&
          phones.includes(ticket.passenger.phoneNumber));
      // Another passenger's seat on a booking it only travels on: not theirs.
      if (!allowed) throw new NotFoundException('Booking not found.');
    }

    if (booking.status !== DbBookingStatus.confirmed || !ticket.ticketNumber) {
      throw new ConflictException(
        'Only the ticket of a paid booking can be sent again.',
      );
    }
    if (ticket.cancelledAt) {
      throw new ConflictException('This seat was cancelled.');
    }
    if (ticket.isBoarded) {
      throw new ConflictException('This passenger has already boarded.');
    }
    if (
      booking.trip.status === DbTripStatus.cancelled ||
      booking.trip.status === DbTripStatus.completed ||
      booking.trip.departureTime.getTime() + VALID_AFTER_DEPARTURE_MS <
        Date.now()
    ) {
      throw new ConflictException('This ticket is no longer valid.');
    }

    // F26: a passenger without a phone of their own gets it through the contact phone.
    const phone =
      ticket.passenger.phoneNumber?.trim() || booking.contactPhone?.trim();
    if (!phone) {
      throw new ConflictException(
        'There is no phone number on this booking to send the ticket to.',
      );
    }

    await this.allowResend(ticket.id);

    const bookedBy =
      booking.bookingType === DbBookingType.proxy && booking.contactName
        ? `. Booked by ${booking.contactName}.`
        : '';
    // Kind "booking": recorded and retried like the first ticket SMS (F44).
    const outbox = await queueSms(this.prisma, [
      {
        kind: 'booking',
        phone,
        bookingId: booking.id,
        tripId: booking.tripId,
        message: `Dear ${ticket.passenger.fullName}. Booking ref. = ${booking.bookingReference}. Ticket no. = ${ticket.ticketNumber} and seat no. = ${ticket.seatNumber}${bookedBy}`,
      },
    ]);
    if (audit) {
      await recordAudit(this.prisma, {
        actor: audit.actor,
        action: 'booking.ticket_resent',
        entityType: 'booking',
        entityId: booking.id,
        companyId: audit.companyId,
        details: { seat: ticket.seatNumber },
      });
    }
    const sent = (await deliverQueued(this.prisma, outbox)) === outbox.length;
    if (!sent) {
      this.logger.error(
        `Ticket resend SMS failed for booking ${booking.id}; it will be retried`,
      );
    }
    const sentTo = normalizeEthiopianPhone(phone);
    return {
      sent,
      sentTo,
      message: sent
        ? `Ticket sent again to ${sentTo}.`
        : 'We could not send the SMS right now. It will be retried in a few minutes.',
    };
  }

  /** One resend per seat every RESEND_COOLDOWN_S, RESENDS_PER_DAY a day (429). */
  private async allowResend(bookingPassengerId: string): Promise<void> {
    const cooldown = await this.redis.set(
      `booking:ticket-resend:cooldown:${bookingPassengerId}`,
      '1',
      'EX',
      RESEND_COOLDOWN_S,
      'NX',
    );
    if (cooldown !== 'OK') {
      throw new HttpException(
        'This ticket was sent again recently. Please wait 10 minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const dayKey = `booking:ticket-resend:day:${bookingPassengerId}`;
    const count = await this.redis.incr(dayKey);
    if (count === 1) await this.redis.expire(dayKey, 86_400);
    if (count > RESENDS_PER_DAY) {
      throw new HttpException(
        'This ticket was sent again too many times today. Please try tomorrow.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}
