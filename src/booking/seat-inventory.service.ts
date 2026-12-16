import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { Trip } from 'src/entity/trip.entity';
import { TripSeat } from 'src/entity/trip-seat.entity';
import { TripSeatStatus } from 'src/enums/trip-seat-status.enum';
import { EntityManager } from 'typeorm';

/**
 * The only component allowed to change `trip_seats.status` and the trip seat
 * counters (TRIP_SEAT_INVENTORY_REMEDIATION_PLAN.md §4–§5).
 *
 * Rules every method follows:
 * - Runs inside the caller's transaction (takes its EntityManager, never opens one).
 * - Every seat write is filtered by seat ids AND tripId AND owning booking AND
 *   expected current status. Never by seat number alone.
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
    manager: EntityManager,
    tripId: string,
    seatNumbers: string[],
  ): Promise<TripSeat[]> {
    if (seatNumbers.length === 0) {
      throw new BadRequestException('At least one seat is required');
    }

    const seats = await manager
      .getRepository(TripSeat)
      .createQueryBuilder('seat')
      .where('seat.tripId = :tripId', { tripId })
      .andWhere('seat.seatNumber IN (:...seatNumbers)', { seatNumbers })
      .orderBy('seat.id', 'ASC')
      .setLock('pessimistic_write')
      .getMany();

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
    manager: EntityManager,
    tripId: string,
    seatIds: string[],
  ): Promise<TripSeat[]> {
    if (seatIds.length === 0) {
      return [];
    }

    return manager
      .getRepository(TripSeat)
      .createQueryBuilder('seat')
      .where('seat.tripId = :tripId', { tripId })
      .andWhere('seat.id IN (:...seatIds)', { seatIds })
      .orderBy('seat.id', 'ASC')
      .setLock('pessimistic_write')
      .getMany();
  }

  /** AVAILABLE → HELD, owned by the booking. */
  async holdSeats(
    manager: EntityManager,
    tripId: string,
    seatIds: string[],
    bookingId: string,
    expiresAt: Date,
  ): Promise<void> {
    const result = await manager
      .createQueryBuilder()
      .update(TripSeat)
      .set({ status: TripSeatStatus.HELD, bookingId, expiresAt })
      .where('id IN (:...seatIds)', { seatIds })
      .andWhere('"tripId" = :tripId', { tripId })
      .andWhere('status = :from', { from: TripSeatStatus.AVAILABLE })
      .andWhere('"bookingId" IS NULL')
      .execute();

    this.assertAffected(result.affected, seatIds.length);
    await this.adjustCounters(manager, tripId, { available: -seatIds.length });
  }

  /**
   * HELD → BOOKED. Only seats of this trip held by this booking. Holds made
   * before the fix have no owner recorded; they are accepted only because the
   * caller passes ids taken from this booking's own booking_passengers rows.
   */
  async confirmSeats(
    manager: EntityManager,
    tripId: string,
    seatIds: string[],
    bookingId: string,
  ): Promise<void> {
    if (seatIds.length === 0) {
      throw new ConflictException('Booking has no seats to confirm');
    }

    const result = await manager
      .createQueryBuilder()
      .update(TripSeat)
      .set({ status: TripSeatStatus.BOOKED, bookingId, expiresAt: null })
      .where('id IN (:...seatIds)', { seatIds })
      .andWhere('"tripId" = :tripId', { tripId })
      .andWhere('status = :from', { from: TripSeatStatus.HELD })
      .andWhere('("bookingId" = :bookingId OR "bookingId" IS NULL)', {
        bookingId,
      })
      .execute();

    this.assertAffected(result.affected, seatIds.length);
    await this.adjustCounters(manager, tripId, { booked: seatIds.length });
  }

  /**
   * HELD → AVAILABLE or BOOKED → AVAILABLE for seats of this trip owned by this
   * booking. Returns the number of seats released. With `strict`, any seat not
   * in the expected state aborts the transaction; without it (expiry) the
   * shortfall is returned so the caller can log it and still make progress.
   */
  async releaseSeats(
    manager: EntityManager,
    tripId: string,
    seatIds: string[],
    bookingId: string,
    from: TripSeatStatus.HELD | TripSeatStatus.BOOKED,
    strict: boolean,
  ): Promise<number> {
    if (seatIds.length === 0) {
      return 0;
    }

    const result = await manager
      .createQueryBuilder()
      .update(TripSeat)
      .set({
        status: TripSeatStatus.AVAILABLE,
        bookingId: null,
        expiresAt: null,
      })
      .where('id IN (:...seatIds)', { seatIds })
      .andWhere('"tripId" = :tripId', { tripId })
      .andWhere('status = :from', { from })
      .andWhere('("bookingId" = :bookingId OR "bookingId" IS NULL)', {
        bookingId,
      })
      .execute();

    const released = result.affected ?? 0;
    if (strict) {
      this.assertAffected(released, seatIds.length);
    }

    if (released > 0) {
      await this.adjustCounters(manager, tripId, {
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
    manager: EntityManager,
    tripId: string,
    delta: { available?: number; booked?: number },
  ): Promise<void> {
    const available = delta.available ?? 0;
    const booked = delta.booked ?? 0;
    if (available === 0 && booked === 0) {
      return;
    }

    const result = await manager
      .createQueryBuilder()
      .update(Trip)
      .set({
        availableSeats: () =>
          'LEAST(GREATEST("availableSeats" + :available, 0), "totalSeats")',
        bookedSeats: () =>
          'LEAST(GREATEST("bookedSeats" + :booked, 0), "totalSeats")',
      })
      .where('id = :tripId', { tripId })
      .setParameters({ available, booked })
      .execute();

    this.assertAffected(result.affected, 1);
  }

  private assertAffected(affected: number | undefined, expected: number) {
    if ((affected ?? 0) !== expected) {
      throw new ConflictException(
        'Seat inventory changed during the operation. Nothing was saved; please try again.',
      );
    }
  }
}
