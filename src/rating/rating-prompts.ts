import { randomInt } from 'node:crypto';
import { Prisma } from 'src/generated/prisma/client';
import {
  BookingStatus,
  BookingType,
  NotificationKind,
} from 'src/generated/prisma/enums';
import { normalizeEthiopianPhone } from 'src/common/ethiopian-phone';
import { OutboxItem, queueSms } from 'src/notification/outbox';

/**
 * F45 (SRD FR17, RR01–RR05, BR09; decisions 2026-12-21): when a trip is
 * completed, each passenger who boarded gets one rating prompt by SMS with a
 * code (valid 7 days) to rate the trip from 1 to 5.
 *
 * - Only boarded seats of completed bookings are asked.
 * - The SMS goes to the passenger's own phone; without one, to the booking's
 *   contact only on a self booking (the contact travelled). A proxy booker who
 *   did not travel is never asked.
 * - One prompt per trip and phone (BR09, unique in rating_requests).
 * - With RATING_URL (an http(s) page) the SMS carries a link to it with the
 *   code; without it, the code alone. Replying by SMS (RR03) is not supported
 *   yet: it needs the provider's inbound messages.
 */

export const RATING_REQUEST_TTL_MS = 7 * 24 * 3_600_000;

/** No 0/O, 1/I/L: easy to read out and type. */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const RATING_CODE_LENGTH = 8;

export function newRatingCode(): string {
  let code = '';
  for (let i = 0; i < RATING_CODE_LENGTH; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

/** RATING_URL when set to an http(s) URL, else null. */
export function ratingPageUrl(): string | null {
  const value = process.env.RATING_URL?.trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? value : null;
  } catch {
    return null;
  }
}

/** The rating page link for one code. */
export function ratingLink(pageUrl: string, code: string): string {
  const url = new URL(pageUrl);
  url.searchParams.set('code', code);
  return url.toString();
}

export function ratingPromptMessage(
  trip: { company: string; origin: string; destination: string },
  code: string,
  pageUrl: string | null,
): string {
  const intro = `Thank you for travelling with ${trip.company}, ${trip.origin} -> ${trip.destination}.`;
  return pageUrl
    ? `${intro} Rate your trip from 1 to 5: ${ratingLink(pageUrl, code)}`
    : `${intro} Rate your trip from 1 to 5 with code ${code} (valid 7 days).`;
}

export interface CompletedTrip {
  id: string;
  companyId: string;
  company: { name: string };
  originCity: { cityName: string };
  destinationCity: { cityName: string };
}

/**
 * In the transaction that completes the trip: records a rating request per
 * boarded passenger's phone and queues its SMS. Returns the queued messages,
 * to send after commit.
 */
export async function createRatingPrompts(
  tx: Prisma.TransactionClient,
  trip: CompletedTrip,
  now = new Date(),
): Promise<OutboxItem[]> {
  const seats = await tx.bookingPassenger.findMany({
    where: {
      tripId: trip.id,
      cancelledAt: null,
      isBoarded: true,
      booking: { status: BookingStatus.completed },
    },
    select: {
      bookingId: true,
      passenger: { select: { fullName: true, phoneNumber: true } },
      booking: { select: { bookingType: true, contactPhone: true } },
    },
    orderBy: [{ boardedAt: 'asc' }, { id: 'asc' }],
  });

  const byPhone = new Map<
    string,
    { bookingId: string; passengerName: string | null }
  >();
  for (const seat of seats) {
    const raw =
      seat.passenger.phoneNumber?.trim() ||
      (seat.booking.bookingType === BookingType.self
        ? seat.booking.contactPhone?.trim()
        : null);
    if (!raw) continue;
    const phone = normalizeEthiopianPhone(raw);
    if (!byPhone.has(phone)) {
      byPhone.set(phone, {
        bookingId: seat.bookingId,
        passengerName: seat.passenger.fullName?.trim() || null,
      });
    }
  }
  if (byPhone.size === 0) return [];

  const expiresAt = new Date(now.getTime() + RATING_REQUEST_TTL_MS);
  // skipDuplicates: a request already there for the phone (BR09) is not
  // repeated. A code clash (1 in ~10^12) would skip that prompt rather than
  // undo the trip's completion.
  const requests = await tx.ratingRequest.createManyAndReturn({
    data: [...byPhone].map(([phone, p]) => ({
      code: newRatingCode(),
      tripId: trip.id,
      companyId: trip.companyId,
      bookingId: p.bookingId,
      phone,
      passengerName: p.passengerName,
      expiresAt,
    })),
    skipDuplicates: true,
    select: { code: true, phone: true, bookingId: true },
  });

  const pageUrl = ratingPageUrl();
  const summary = {
    company: trip.company.name,
    origin: trip.originCity.cityName,
    destination: trip.destinationCity.cityName,
  };
  return queueSms(
    tx,
    requests.map((r) => ({
      kind: NotificationKind.rating,
      phone: r.phone,
      message: ratingPromptMessage(summary, r.code, pageUrl),
      bookingId: r.bookingId,
      tripId: trip.id,
    })),
    now,
  );
}
