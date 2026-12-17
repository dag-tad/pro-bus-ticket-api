import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { TripSeatStatus as DbTripSeatStatus } from 'src/generated/prisma/enums';
import { TripSeatStatus } from 'src/enums/trip-seat-status.enum';

/** The caller's transaction (from `prisma.$transaction(async (tx) => …)`). */
export type Tx = Prisma.TransactionClient;

/** A trip seat as read under a row lock. */
export interface LockedSeat {
  id: string;
  tripId: string;
  seatNumber: string;
  status: TripSeatStatus;
  bookingId: string | null;
  expiresAt: Date | null;
}

const dbStatus = (status: TripSeatStatus) =>
  status as string as DbTripSeatStatus;

/**
 * The only component allowed to change `trip_seats.status` and the trip seat
 * counters (TRIP_SEAT_INVENTORY_REMEDIATION_PLAN.md §4–§5).
 *
 * Rules every method follows:
 * - Runs inside the caller's transaction (takes its client, never opens one).
 * - Every seat write is filtered by seat ids AND tripId AND owning booking AND
 *   expected current status. Never by seat number alone. Each write is a single
 *   conditional UPDATE (Prisma `updateMany`), so the filters are re-checked
 *   against the latest row version under concurrency.
 * - The number of changed rows must equal the number requested, otherwise it
 *   throws so the caller's whole transaction rolls back.
 * - Counters change on the given trip only, by the number of rows changed.
 */
@Injectable()
export class SeatInventoryService {
  /**
   * Locks the requested seats of one trip, in id order, for the rest of the
   * caller's transaction. Throws 400 for a seat number that is not on the trip
   * and 409 for a seat that is not AVAILABLE.
   */
  async lockAvailableSeats(
    tx: Tx,
    tripId: string,
    seatNumbers: string[],
  ): Promise<LockedSeat[]> {
    if (seatNumbers.length === 0) {
      throw new BadRequestException('At least one seat is required');
    }

    const seats = await tx.$queryRaw<LockedSeat[]>`
      SELECT id, "tripId", "seatNumber", status::text AS status, "bookingId", "expiresAt"
      FROM trip_seats
      WHERE "tripId" = ${tripId}::uuid
        AND "seatNumber" IN (${Prisma.join(seatNumbers)})
      ORDER BY id ASC
      FOR UPDATE`;

    const found = new Set(seats.map((seat) => seat.seatNumber));
    const missing = seatNumbers.filter((number) => !found.has(number));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Seat ${missing.join(', ')} does not exist on this trip`,
      );
    }

    const unavailable = seats.filter(
      (seat) => seat.status !== TripSeatStatus.AVAILABLE,
    );
    if (unavailable.length > 0) {
      throw new ConflictException(
        `Seat ${unavailable.map((seat) => seat.seatNumber).join(', ')} is no longer available`,
      );
    }

    return seats;
  }

  /**
   * Locks seats that already belong to a booking (by id), restricted to the
   * booking's trip. Rows on any other trip are never returned.
   */
  async lockBookingSeats(
    tx: Tx,
    tripId: string,
    seatIds: string[],
  ): Promise<LockedSeat[]> {
    if (seatIds.length === 0) {
      return [];
    }

    return tx.$queryRaw<LockedSeat[]>`
      SELECT id, "tripId", "seatNumber", status::text AS status, "bookingId", "expiresAt"
      FROM trip_seats
      WHERE "tripId" = ${tripId}::uuid
        AND id IN (${Prisma.join(seatIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY id ASC
      FOR UPDATE`;
  }

  /** AVAILABLE → HELD, owned by the booking. */
  async holdSeats(
    tx: Tx,
    tripId: string,
    seatIds: string[],
    bookingId: string,
    expiresAt: Date,
  ): Promise<void> {
    const result = await tx.tripSeat.updateMany({
      where: {
        id: { in: seatIds },
        tripId,
        status: dbStatus(TripSeatStatus.AVAILABLE),
        bookingId: null,
      },
      data: { status: dbStatus(TripSeatStatus.HELD), bookingId, expiresAt },
    });

    this.assertAffected(result.count, seatIds.length);
    await this.adjustCounters(tx, tripId, { available: -seatIds.length });
  }

  /**
   * HELD → BOOKED. Only seats of this trip held by this booking. Holds made
   * before the fix have no owner recorded; they are accepted only because the
   * caller passes ids taken from this booking's own booking_passengers rows.
   */
  async confirmSeats(
    tx: Tx,
    tripId: string,
    seatIds: string[],
    bookingId: string,
  ): Promise<void> {
    if (seatIds.length === 0) {
      throw new ConflictException('Booking has no seats to confirm');
    }

    const result = await tx.tripSeat.updateMany({
      where: {
        id: { in: seatIds },
        tripId,
        status: dbStatus(TripSeatStatus.HELD),
        OR: [{ bookingId }, { bookingId: null }],
      },
      data: {
        status: dbStatus(TripSeatStatus.BOOKED),
        bookingId,
        expiresAt: null,
      },
    });

    this.assertAffected(result.count, seatIds.length);
    await this.adjustCounters(tx, tripId, { booked: seatIds.length });
  }

  /**
   * HELD → AVAILABLE or BOOKED → AVAILABLE for seats of this trip owned by this
   * booking. Returns the number of seats released. With `strict`, any seat not
   * in the expected state aborts the transaction; without it (expiry) the
   * shortfall is returned so the caller can log it and still make progress.
   */
  async releaseSeats(
    tx: Tx,
    tripId: string,
    seatIds: string[],
    bookingId: string,
    from: TripSeatStatus.HELD | TripSeatStatus.BOOKED,
    strict: boolean,
  ): Promise<number> {
    if (seatIds.length === 0) {
      return 0;
    }

    const result = await tx.tripSeat.updateMany({
      where: {
        id: { in: seatIds },
        tripId,
        status: dbStatus(from),
        OR: [{ bookingId }, { bookingId: null }],
      },
      data: {
        status: dbStatus(TripSeatStatus.AVAILABLE),
        bookingId: null,
        expiresAt: null,
      },
    });

    const released = result.count;
    if (strict) {
      this.assertAffected(released, seatIds.length);
    }

    if (released > 0) {
      await this.adjustCounters(tx, tripId, {
        available: released,
        booked: from === TripSeatStatus.BOOKED ? -released : 0,
      });
    }

    return released;
  }

  /**
   * Atomic, relative counter update on one trip. Clamped because counters on
   * existing trips may already have drifted (audit F06); the seat rows, not the
   * counters, are authoritative. Phase B recomputes the counters from the rows.
   */
  private async adjustCounters(
    tx: Tx,
    tripId: string,
    delta: { available?: number; booked?: number },
  ): Promise<void> {
    const available = delta.available ?? 0;
    const booked = delta.booked ?? 0;
    if (available === 0 && booked === 0) {
      return;
    }

    const affected = await tx.$executeRaw`
      UPDATE trips
      SET "availableSeats" = LEAST(GREATEST("availableSeats" + ${available}::int, 0), "totalSeats"),
          "bookedSeats" = LEAST(GREATEST("bookedSeats" + ${booked}::int, 0), "totalSeats"),
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE id = ${tripId}::uuid`;

    this.assertAffected(affected, 1);
  }

  private assertAffected(affected: number, expected: number) {
    if (affected !== expected) {
      throw new ConflictException(
        'Seat inventory changed during the operation. Nothing was saved; please try again.',
      );
    }
  }
}
