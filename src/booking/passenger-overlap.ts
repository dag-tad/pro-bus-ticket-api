import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { BookingStatus as DbBookingStatus } from 'src/generated/prisma/enums';
import {
  normalizeEthiopianPhone,
  phoneSpellings,
} from 'src/common/ethiopian-phone';
import type { Tx } from './seat-inventory.service';

/**
 * BR05 / BR11 (audit F41, Q8 user decisions):
 * - a passenger is recognised by their own mobile number (any spelling) or
 *   their national ID. A phone given for two or more passengers of the same
 *   booking (a parent's number for the family) is a contact number and
 *   identifies none of them; a passenger with neither phone nor ID (a child,
 *   an elderly person) is not checked;
 * - two trips overlap when each departs before the other arrives (scheduled
 *   times; back-to-back trips are fine);
 * - paid seats and seats on a live hold count; cancelled seats and expired or
 *   cancelled bookings do not;
 * - checked when a booking is made, whoever makes it (guest, account, proxy,
 *   sales); a later schedule change (F40) is not refused for it.
 */
export type PassengerIdentity = {
  fullName: string;
  phone: string | null;
  idNumber: string | null;
};

const normalPhone = (phone?: string | null) =>
  phone?.trim() ? normalizeEthiopianPhone(phone) : null;
const normalId = (id?: string | null) =>
  id?.trim() ? id.trim().toUpperCase() : null;

/**
 * The identities of one booking's passengers: a phone shared by several of
 * them is dropped (a contact number, not anyone's identity).
 */
export function passengerIdentities(
  passengers: {
    fullName: string;
    phone?: string | null;
    idNumber?: string | null;
  }[],
): PassengerIdentity[] {
  const phones = passengers.map((p) => normalPhone(p.phone));
  const uses = new Map<string, number>();
  for (const phone of phones) {
    if (phone) uses.set(phone, (uses.get(phone) ?? 0) + 1);
  }
  return passengers.map((p, i) => {
    const phone = phones[i];
    return {
      fullName: p.fullName,
      phone: phone && uses.get(phone) === 1 ? phone : null,
      idNumber: normalId(p.idNumber),
    };
  });
}

function keysOf(identity: PassengerIdentity): string[] {
  return [
    ...(identity.phone ? [`phone:${identity.phone}`] : []),
    ...(identity.idNumber ? [`id:${identity.idNumber}`] : []),
  ];
}

/**
 * Refuses the booking (in the caller's transaction) if a national ID appears
 * twice in it, or a passenger already has a paid seat or a live hold on a trip
 * whose scheduled times overlap `trip`. Takes a transaction-scoped advisory
 * lock per phone and ID, in a fixed order, so two checkouts for the same
 * person cannot both pass; call it before locking seats.
 */
export async function assertNoPassengerOverlap(
  tx: Tx,
  trip: { departureTime: Date; arrivalTime: Date },
  passengers: PassengerIdentity[],
  now: Date,
): Promise<void> {
  const keys = new Set<string>();
  for (const passenger of passengers) {
    for (const key of keysOf(passenger)) {
      // only an ID can repeat here: shared phones were dropped
      if (keys.has(key)) {
        throw new BadRequestException(
          `${passenger.fullName} appears more than once in this booking (the same national ID).`,
        );
      }
      keys.add(key);
    }
  }
  if (keys.size === 0) return;

  for (const key of [...keys].sort()) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`passenger:${key}`}, 0))::text`;
  }

  const phones = passengers.flatMap((p) =>
    p.phone ? phoneSpellings(p.phone) : [],
  );
  const ids = passengers.flatMap((p) => (p.idNumber ? [p.idNumber] : []));
  const identityFilter: Prisma.PassengerWhereInput[] = [
    ...(phones.length ? [{ phoneNumber: { in: phones } }] : []),
    ...ids.map((id) => ({
      idNumber: { equals: id, mode: 'insensitive' as const },
    })),
  ];

  const candidates = await tx.bookingPassenger.findMany({
    where: {
      cancelledAt: null,
      passenger: { OR: identityFilter },
      booking: {
        OR: [
          {
            status: {
              in: [DbBookingStatus.confirmed, DbBookingStatus.completed],
            },
          },
          { status: DbBookingStatus.pending, expiresAt: { gt: now } },
        ],
      },
      trip: {
        departureTime: { lt: trip.arrivalTime },
        arrivalTime: { gt: trip.departureTime },
      },
    },
    select: {
      passenger: { select: { phoneNumber: true, idNumber: true } },
      // the same rule for stored bookings: a phone shared there is no identity
      booking: {
        select: {
          passengers: {
            select: { passenger: { select: { phoneNumber: true } } },
          },
        },
      },
    },
  });

  for (const candidate of candidates) {
    const stored = passengerIdentities(
      candidate.booking.passengers.map((p) => ({
        fullName: '',
        phone: p.passenger.phoneNumber,
      })),
    );
    const storedPhone = normalPhone(candidate.passenger.phoneNumber);
    const phoneIdentifies =
      storedPhone !== null && stored.some((s) => s.phone === storedPhone);
    const storedId = normalId(candidate.passenger.idNumber);
    const who = passengers.find(
      (p) =>
        (phoneIdentifies && p.phone === storedPhone) ||
        (storedId !== null && p.idNumber === storedId),
    );
    if (who) {
      throw new ConflictException(
        `${who.fullName} already has a booked trip at an overlapping time (the same phone or ID).`,
      );
    }
  }
}
