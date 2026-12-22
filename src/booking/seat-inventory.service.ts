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

/** Seat numbers for a message, in seat order. */
const numbers = (seats: { seatNumber: string }[]) =>
  seats
    .map((seat) => seat.seatNumber)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .join(', ');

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
   * F40: the trip moves to another bus, and its seat rows follow the new bus
   * layout (`seatNumbers`):
   * - every HELD or BOOKED seat must exist on the new bus (409 otherwise);
   * - an AVAILABLE seat the new bus lacks is deleted, or BLOCKED when booking
   *   history (a cancelled ticket) still refers to it;
   * - a seat number new to the trip is added AVAILABLE, and a BLOCKED row of
   *   that number is reopened.
   * The counters are then recomputed from the rows; BLOCKED rows are not seats
   * of the trip and are not counted.
   *
   * F50: a seat the company admin blocked stays blocked (and counted) when the
   * new bus has it; when it does not, it goes like an AVAILABLE seat. Only a
   * seat removed with an earlier bus is reopened.
   */
  async changeLayout(
    tx: Tx,
    tripId: string,
    seatNumbers: string[],
  ): Promise<void> {
    const seats = await tx.$queryRaw<
      (LockedSeat & { blockedAt: Date | null })[]
    >`
      SELECT id, "tripId", "seatNumber", status::text AS status, "bookingId", "expiresAt",
             "blockedAt"
      FROM trip_seats
      WHERE "tripId" = ${tripId}::uuid
      ORDER BY id ASC
      FOR UPDATE`;
    const wanted = new Set(seatNumbers);
    const taken = seats
      .filter(
        (seat) =>
          (seat.status === TripSeatStatus.HELD ||
            seat.status === TripSeatStatus.BOOKED) &&
          !wanted.has(seat.seatNumber),
      )
      .map((seat) => seat.seatNumber)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (taken.length > 0) {
      throw new ConflictException(
        `The new bus has no seat ${taken.join(', ')}, which is booked or held on this trip.`,
      );
    }

    const companyBlocked = (seat: (typeof seats)[number]) =>
      seat.status === TripSeatStatus.BLOCKED && seat.blockedAt !== null;
    const gone = seats.filter(
      (seat) =>
        (seat.status === TripSeatStatus.AVAILABLE || companyBlocked(seat)) &&
        !wanted.has(seat.seatNumber),
    );
    if (gone.length > 0) {
      const referenced = new Set(
        (
          await tx.bookingPassenger.findMany({
            where: { tripSeatId: { in: gone.map((seat) => seat.id) } },
            select: { tripSeatId: true },
          })
        ).map((row) => row.tripSeatId),
      );
      const remove = gone.filter((s) => !referenced.has(s.id)).map((s) => s.id);
      const block = gone.filter((s) => referenced.has(s.id)).map((s) => s.id);
      const unowned = {
        tripId,
        status: {
          in: [
            dbStatus(TripSeatStatus.AVAILABLE),
            dbStatus(TripSeatStatus.BLOCKED),
          ],
        },
        bookingId: null,
      };
      if (remove.length > 0) {
        const result = await tx.tripSeat.deleteMany({
          where: { id: { in: remove }, ...unowned },
        });
        this.assertAffected(result.count, remove.length);
      }
      if (block.length > 0) {
        const result = await tx.tripSeat.updateMany({
          where: { id: { in: block }, ...unowned },
          data: {
            status: dbStatus(TripSeatStatus.BLOCKED),
            expiresAt: null,
            // no longer a seat of the trip: not a company block (F50)
            blockedAt: null,
            blockedById: null,
            blockReason: null,
          },
        });
        this.assertAffected(result.count, block.length);
      }
    }

    const byNumber = new Map(seats.map((seat) => [seat.seatNumber, seat]));
    const reopen = seatNumbers
      .map((number) => byNumber.get(number))
      .filter(
        (seat) =>
          seat?.status === TripSeatStatus.BLOCKED && seat.blockedAt === null,
      )
      .map((seat) => seat!.id);
    if (reopen.length > 0) {
      const result = await tx.tripSeat.updateMany({
        where: {
          id: { in: reopen },
          tripId,
          status: dbStatus(TripSeatStatus.BLOCKED),
          blockedAt: null,
        },
        data: { status: dbStatus(TripSeatStatus.AVAILABLE) },
      });
      this.assertAffected(result.count, reopen.length);
    }
    const added = seatNumbers.filter((number) => !byNumber.has(number));
    if (added.length > 0) {
      await tx.tripSeat.createMany({
        data: added.map((seatNumber) => ({ tripId, seatNumber })),
      });
    }

    const affected = await tx.$executeRaw`
      UPDATE trips
      SET "totalSeats" = (SELECT count(*) FROM trip_seats
                          WHERE "tripId" = ${tripId}::uuid
                            AND (status <> 'BLOCKED' OR "blockedAt" IS NOT NULL)),
          "availableSeats" = (SELECT count(*) FROM trip_seats
                              WHERE "tripId" = ${tripId}::uuid AND status = 'AVAILABLE'),
          "bookedSeats" = (SELECT count(*) FROM trip_seats
                           WHERE "tripId" = ${tripId}::uuid AND status = 'BOOKED'),
          "updatedAt" = CURRENT_TIMESTAMP
      WHERE id = ${tripId}::uuid`;
    this.assertAffected(affected, 1);
  }

  /**
   * F50 (TC05): the company admin blocks AVAILABLE seats of the trip: out of
   * sale for everyone until unblocked, still counted in the trip's seats.
   * Already blocked seats are left as they are. 400 for a seat the trip does
   * not have; 409 for a held or booked seat. Returns the seats now blocked.
   */
  async blockSeats(
    tx: Tx,
    tripId: string,
    seatNumbers: string[],
    actorId: string,
    reason: string | null,
  ): Promise<string[]> {
    const seats = await this.lockForBlocking(tx, tripId, seatNumbers);
    const taken = seats.filter(
      (seat) =>
        seat.status === TripSeatStatus.HELD ||
        seat.status === TripSeatStatus.BOOKED,
    );
    if (taken.length > 0) {
      throw new ConflictException(
        `Seat ${numbers(taken)} is held or booked and cannot be blocked.`,
      );
    }
    const open = seats.filter((s) => s.status === TripSeatStatus.AVAILABLE);
    if (open.length > 0) {
      const result = await tx.tripSeat.updateMany({
        where: {
          id: { in: open.map((s) => s.id) },
          tripId,
          status: dbStatus(TripSeatStatus.AVAILABLE),
          bookingId: null,
        },
        data: {
          status: dbStatus(TripSeatStatus.BLOCKED),
          blockedAt: new Date(),
          blockedById: actorId,
          blockReason: reason,
        },
      });
      this.assertAffected(result.count, open.length);
      await this.adjustCounters(tx, tripId, { available: -open.length });
    }
    return open.map((s) => s.seatNumber);
  }

  /**
   * F50: makes seats the company admin blocked AVAILABLE again. Seats already
   * available are left as they are; 409 for a held or booked seat. Returns
   * the seats now available.
   */
  async unblockSeats(
    tx: Tx,
    tripId: string,
    seatNumbers: string[],
  ): Promise<string[]> {
    const seats = await this.lockForBlocking(tx, tripId, seatNumbers);
    const taken = seats.filter(
      (seat) =>
        seat.status === TripSeatStatus.HELD ||
        seat.status === TripSeatStatus.BOOKED,
    );
    if (taken.length > 0) {
      throw new ConflictException(
        `Seat ${numbers(taken)} is held or booked, not blocked.`,
      );
    }
    const blocked = seats.filter((s) => s.status === TripSeatStatus.BLOCKED);
    if (blocked.length > 0) {
      const result = await tx.tripSeat.updateMany({
        where: {
          id: { in: blocked.map((s) => s.id) },
          tripId,
          status: dbStatus(TripSeatStatus.BLOCKED),
          blockedAt: { not: null },
        },
        data: {
          status: dbStatus(TripSeatStatus.AVAILABLE),
          blockedAt: null,
          blockedById: null,
          blockReason: null,
        },
      });
      this.assertAffected(result.count, blocked.length);
      await this.adjustCounters(tx, tripId, { available: blocked.length });
    }
    return blocked.map((s) => s.seatNumber);
  }

  /**
   * Locks the seats in id order (as bookings do). A seat the trip's bus no
   * longer has (BLOCKED without a company block) counts as not on the trip.
   */
  private async lockForBlocking(
    tx: Tx,
    tripId: string,
    seatNumbers: string[],
  ): Promise<LockedSeat[]> {
    if (seatNumbers.length === 0) {
      throw new BadRequestException('At least one seat is required');
    }
    const rows = await tx.$queryRaw<
      (LockedSeat & { blockedAt: Date | null })[]
    >`
      SELECT id, "tripId", "seatNumber", status::text AS status, "bookingId", "expiresAt",
             "blockedAt"
      FROM trip_seats
      WHERE "tripId" = ${tripId}::uuid
        AND "seatNumber" IN (${Prisma.join(seatNumbers)})
      ORDER BY id ASC
      FOR UPDATE`;
    const seats = rows.filter(
      (seat) =>
        !(seat.status === TripSeatStatus.BLOCKED && seat.blockedAt === null),
    );
    const found = new Set(seats.map((seat) => seat.seatNumber));
    const missing = [...new Set(seatNumbers)].filter((n) => !found.has(n));
    if (missing.length > 0) {
      throw new BadRequestException(
        `Seat ${missing.join(', ')} does not exist on this trip`,
      );
    }
    return seats;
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
