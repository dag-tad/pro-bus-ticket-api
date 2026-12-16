import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import axios from 'axios';
import { CreateBookingDTO } from 'src/dto/create-booking.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { BookingPassenger } from 'src/entity/booking-passenger.entity';
import { Booking } from 'src/entity/booking.entity';
import { CancellationPolicy } from 'src/entity/cancellation-policy.entity';
import { Passenger } from 'src/entity/passenger.entity';
import { TripSeat } from 'src/entity/trip-seat.entity';
import { Trip } from 'src/entity/trip.entity';
import { BookingStatus } from 'src/enums/booking-status.enum';
import { BookingType } from 'src/enums/booking-type.enum';
import { TripSeatStatus } from 'src/enums/trip-seat-status.enum';
import { TripStatus } from 'src/enums/trip-status.enum';
import { sendSMS } from 'src/util/send-message';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { SeatInventoryService } from './seat-inventory.service';

/** How long to wait for StarPay to create an order before giving up. */
const STARPAY_TIMEOUT_MS = 15_000;

/** Maximum expired bookings released per call, so one page view stays fast. */
const EXPIRY_BATCH_SIZE = 100;

export type PaymentCallbackOutcome =
  | 'confirmed'
  | 'already_confirmed'
  | 'payment_failed'
  | 'ignored'
  | 'review_required'
  | 'unmatched';

type PendingNotification = { phone: string; message: string };

/** The part of StarPay's create-order response this service reads. */
type StarPayCreateOrderResponse = {
  data?: { order_id?: unknown };
  [key: string]: unknown;
};

type BookingTransitionFields = {
  paymentTime?: Date;
  cancellationTime?: Date;
  cancellationReason?: string;
};

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name);

  constructor(
    @InjectRepository(Trip) private repo: Repository<Trip>,
    @InjectRepository(BookingPassenger) private passengerRepo: Repository<BookingPassenger>,
    @InjectRepository(Booking) private bookingRepo: Repository<Booking>,
    @InjectRepository(CancellationPolicy)
    private policyRepo: Repository<CancellationPolicy>,
    private readonly dataSource: DataSource,
    private readonly seatInventory: SeatInventoryService,
  ) {}

  async searchTrips(
    options: PaginationDto & {
      departureCityId: string;
      arrivalCityId: string;
      departureDate: string;
    },
  ): Promise<any> {
    const {
      page = 1,
      limit = 10,
      search,
      sortBy,
      sortOrder,
      departureCityId,
      arrivalCityId,
      departureDate,
    } = options;
    const skip = (page - 1) * limit;
    const _departureDate = new Date(departureDate).toISOString();
    const date = _departureDate.split('T')[0];

    const startOfDay = new Date(`${date}T00:00:00`);
    const endOfDay = new Date(`${date}T23:59:59.999`);

    const trips = await this.repo
      .createQueryBuilder('trip')
      .leftJoinAndSelect('trip.driver', 'driver')
      .leftJoinAndSelect('trip.company', 'company')
      .leftJoinAndSelect('driver.user', 'user')
      .leftJoinAndSelect('trip.bus', 'bus')
      .leftJoinAndSelect('bus.model', 'model')
      .leftJoinAndSelect('trip.originCity', 'originCity')
      .leftJoinAndSelect('trip.destinationCity', 'destinationCity')
      .leftJoinAndSelect('trip.originTerminal', 'originTerminal')
      .leftJoinAndSelect('trip.destinationTerminal', 'destinationTerminal')
      .where('originCity.id = :departureCityId', { departureCityId })
      .andWhere('destinationCity.id = :arrivalCityId', { arrivalCityId })
      .andWhere('trip.departureTime BETWEEN :startOfDay AND :endOfDay', {
        startOfDay,
        endOfDay,
      })
      .orderBy('trip.departureTime', 'ASC')
      .getMany();

    return trips;
  }

  async getTripDetail(id: string): Promise<any> {
    // Expiry still runs on trip views (existing behaviour) until a scheduler
    // exists (audit E6); a scheduler can call releaseExpiredHolds directly.
    await this.releaseExpiredHolds();

    const trip = await this.repo
      .createQueryBuilder('trip')
      .leftJoinAndSelect('trip.driver', 'driver')
      .leftJoinAndSelect('trip.company', 'company')
      .leftJoinAndSelect('driver.user', 'user')
      .leftJoinAndSelect('trip.bus', 'bus')
      .leftJoinAndSelect('bus.model', 'model')
      .leftJoinAndSelect('trip.originCity', 'originCity')
      .leftJoinAndSelect('trip.destinationCity', 'destinationCity')
      .leftJoinAndSelect('trip.originTerminal', 'originTerminal')
      .leftJoinAndSelect('trip.tripSeats', 'tripSeats')
      .leftJoinAndSelect('trip.destinationTerminal', 'destinationTerminal')
      .where('trip.id = :id', { id })
      .getOne();

    if (!trip) {
      throw new NotFoundException('Invalid trip selected.');
    }

    const _trip = { ...trip } as unknown as any;
    _trip.tripSeats = trip.tripSeats.map((seat: TripSeat) => {
      return {
        id: seat.id,
        seatNumber: seat.seatNumber,
        status: seat.status,
      };
    });

    return _trip;
  }

  /**
   * Expires PENDING bookings whose payment window has passed and frees their
   * held seats on the booking's own trip. Bookings locked by a concurrent
   * payment callback (or another expiry run) are skipped, not waited for.
   * Passenger rows are kept for history.
   */
  async releaseExpiredHolds(): Promise<number> {
    return this.dataSource.transaction(async (manager) => {
      const expiredBookings = await manager
        .getRepository(Booking)
        .createQueryBuilder('booking')
        .where('booking.status = :status', { status: BookingStatus.PENDING })
        .andWhere('booking.expiresAt <= NOW()')
        .orderBy('booking.id', 'ASC')
        .limit(EXPIRY_BATCH_SIZE)
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .getMany();

      for (const booking of expiredBookings) {
        await this.releaseBookingHold(
          manager,
          booking,
          BookingStatus.EXPIRED,
          'Payment timeout',
        );
      }

      return expiredBookings.length;
    });
  }

  async getBookingDetailByBookingNumber(bookingNumber: string): Promise<any> {
    const data  = await this.passengerRepo.createQueryBuilder('bookingPassenger')
      .leftJoinAndSelect('bookingPassenger.booking', 'booking')
      .leftJoinAndSelect('bookingPassenger.passenger', 'passenger')
      .leftJoinAndSelect('bookingPassenger.tripSeat', 'tripSeat')
      .leftJoinAndSelect('booking.trip', 'trip')
      .leftJoinAndSelect('trip.originCity', 'originCity')
      .leftJoinAndSelect('trip.destinationCity', 'destinationCity')
      .leftJoinAndSelect('trip.originTerminal', 'originTerminal')
      .leftJoinAndSelect('trip.destinationTerminal', 'destinationTerminal')
      .leftJoinAndSelect('trip.bus', 'bus')
      .leftJoinAndSelect('trip.company', 'company')
      .leftJoinAndSelect('trip.driver', 'driver')
      .leftJoinAndSelect('trip.route', 'route')
      .leftJoinAndSelect('booking.booker', 'booker')
      .leftJoinAndSelect('booking.payments', 'payments')
      .where('bookingPassenger.ticketNumber = :ticketNumber', { ticketNumber: bookingNumber })
      .getOne();

      if (!data) {
        throw new NotFoundException(`Ticket number: ${bookingNumber} not found`)
      }

      const result = {
        id: data.id,
        passengerName: data.passenger.fullName,
        company: data.booking.trip.company.name,
        plateNumber: data.booking.trip.bus.plateNumber,
        busNumber: data.booking.trip.bus.busNumber,
        tripStatus: data.booking.trip.status,
        BookingStatus: data.booking.status,
        departure: data.booking.trip.originCity.cityName,
        destination: data.booking.trip.destinationCity.cityName,
        tripDuration: data.booking.trip.estimatedDuration,
        departureAt: data.booking.trip.departureTime,
        arrivalAt: data.booking.trip.arrivalTime,
        fare: data.booking.trip.baseFare,
        esitmatedDurateion: data.booking.trip.estimatedDuration,
        seat: data.seatNumber
      }

    return { ...result }
  }

  async getCancellationPolicyByCompanyId(id: string): Promise<any> {
    return await this.policyRepo.findOne({
      where: {
        companyId: id,
      },
      relations: ['company', 'tiers'],
    });
  }

  async createBooking(data: CreateBookingDTO) {
    if (!data.passengers || data.passengers.length === 0) {
      throw new BadRequestException('At least one passenger is required');
    }

    const seatNumbers = data.passengers.map(
      (passenger) => passenger.seatNumber,
    );

    const uniqueSeatNumbers = new Set(seatNumbers);

    if (uniqueSeatNumbers.size !== seatNumbers.length) {
      throw new ConflictException(
        'The same seat cannot be selected more than once',
      );
    }

    const trip = await this.repo
      .createQueryBuilder('trip')
      .leftJoinAndSelect('trip.company', 'company')
      .leftJoinAndSelect('trip.originCity', 'originCity')
      .leftJoinAndSelect('trip.destinationCity', 'destinationCity')
      .leftJoinAndSelect('trip.originTerminal', 'originTerminal')
      .leftJoinAndSelect('trip.destinationTerminal', 'destinationTerminal')
      .where('trip.id = :id', { id: data.tripId })
      .getOne();

    if (!trip) {
      throw new NotFoundException(`Invalid trip`);
    }

    this.assertTripBookable(trip.status);

    const policy = await this.policyRepo.findOne({
      where: {
        companyId: trip.companyId,
        enabled: true,
      },
    });

    const policyId = policy ? policy.id : undefined;

    const _items = data.passengers.map((p: { fullName: string }) => {
      return {
        productId: data.tripId,
        quantity: 1,
        item_name: `${p.fullName} = Trip from ${trip.originCity.cityName} -> ${trip.destinationCity.cityName}`,
        unit_price: Number(trip.baseFare),
      };
    });

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000); // 10 minutes from now

    // ---------------------------------------------------
    // Transaction 1: hold the seats. Short; no external calls inside.
    // ---------------------------------------------------
    const bookingId = await this.dataSource.transaction(async (manager) => {
      // The trip loaded above is only used for display values; re-check the
      // status inside the transaction and never write that stale entity back.
      const currentTrip = await manager.findOne(Trip, {
        where: { id: trip.id },
        select: { id: true, status: true },
      });

      if (!currentTrip) {
        throw new NotFoundException(`Invalid trip`);
      }

      this.assertTripBookable(currentTrip.status);

      const requestedPassengers = [...data.passengers].sort((a, b) =>
        a.seatNumber.localeCompare(b.seatNumber),
      );

      // Locks every requested seat of THIS trip (400 if missing, 409 if taken).
      const lockedSeats = await this.seatInventory.lockAvailableSeats(
        manager,
        trip.id,
        requestedPassengers.map((passenger) => passenger.seatNumber),
      );

      const seatByNumber = new Map(
        lockedSeats.map((seat) => [seat.seatNumber, seat]),
      );

      // fee calculation can be changed based on the discussion I will have with the team
      const farePerPassenger = Number(trip.currentFare ?? trip.baseFare);
      const platformFeePerPassenger = 7.5;

      const fare = farePerPassenger * requestedPassengers.length;

      const platformFee = (platformFeePerPassenger / 100) * fare;

      const totalAmount = fare + platformFee;

      // create booking
      const newBooking = manager.create(Booking, {
        bookingType: BookingType.SELF,
        status: BookingStatus.PENDING,
        fare,
        platformFee,
        totalAmount,
        bookingTime: now,
        expiresAt,
        tripId: trip.id,
        cancellationPolicyId: policyId
      });

      const savedBooking = await manager.save(Booking, newBooking);

      for (const passengerData of requestedPassengers) {
        const tripSeat = seatByNumber.get(passengerData.seatNumber)!;

        const _passenger = manager.create(Passenger, {
          phoneNumber: passengerData.phone,
          fullName: passengerData.fullName,
          idNumber: passengerData.idNumber,
        });

        const passenger = await manager.save(Passenger, _passenger);

        const bookingPassenger = manager.create(BookingPassenger, {
          bookingId: savedBooking.id,
          passengerId: passenger.id,
          tripSeatId: tripSeat.id,
          seatNumber: passengerData.seatNumber,
          fare: farePerPassenger,
          platformFee: platformFeePerPassenger,
          totalAmount: farePerPassenger + platformFeePerPassenger,
          isBoarded: false,
        });

        await manager.save(BookingPassenger, bookingPassenger);
      }

      // AVAILABLE → HELD for exactly these seats of this trip, owned by this
      // booking; decrements this trip's counter once.
      await this.seatInventory.holdSeats(
        manager,
        trip.id,
        lockedSeats.map((seat) => seat.id),
        savedBooking.id,
        expiresAt,
      );

      return savedBooking.id;
    });

    // ---------------------------------------------------
    // Create the StarPay order after the seats are committed as held.
    // ---------------------------------------------------
    let result: { data: StarPayCreateOrderResponse };
    try {
      result = await axios.post<StarPayCreateOrderResponse>(
        process.env.STARPAY_PAYMENT_URL!,
        {
          amount: trip.baseFare * data.passengers.length,
          description: `${trip.originCity.cityName} -> ${trip.destinationCity.cityName}`,
          currency: 'ETB',
          customerName: data.contactPersonName,
          customerPhoneNumber: data.contactPersonPhone,
          items: _items,
          callbackURL: `${process.env.STARPAY_CALLBACK}/booking/payment-callback`,
          expiredAt: expiresAt,
          redirectUrl: 'http://localhost:3001',
          metadata: {
            order_reference: 'ORD-2025-00124',
            custom_field: 'any value',
          },
        },
        {
          headers: {
            'x-api-secret': process.env.STARPAY_API_KEY,
          },
          timeout: STARPAY_TIMEOUT_MS,
        },
      );
    } catch (error) {
      this.logger.error(
        `StarPay order creation failed for booking ${bookingId}: ${(error as Error)?.message}`,
      );
      await this.cancelPendingBooking(bookingId, 'Payment initiation failed');
      throw new BadGatewayException(
        'Unable to initiate payment. Please try again.',
      );
    }

    const orderId = result.data?.data?.order_id;
    if (typeof orderId !== 'string' && typeof orderId !== 'number') {
      this.logger.error(
        `StarPay returned no order id for booking ${bookingId}`,
      );
      await this.cancelPendingBooking(bookingId, 'Payment initiation failed');
      throw new BadGatewayException(
        'Unable to initiate payment. Please try again.',
      );
    }

    const saved = await this.bookingRepo
      .createQueryBuilder()
      .update(Booking)
      .set({ orderNumber: String(orderId) })
      .where('id = :bookingId', { bookingId })
      .andWhere('status = :status', { status: BookingStatus.PENDING })
      .andWhere('"orderNumber" IS NULL')
      .execute();

    if (saved.affected !== 1) {
      // The booking left PENDING in the moments since the hold committed. The
      // StarPay order exists, so a payment may still arrive: flag it.
      this.logger.error(
        `StarPay order ${String(orderId)} created but booking ${bookingId} is no longer pending`,
      );
      await this.bookingRepo
        .createQueryBuilder()
        .update(Booking)
        .set({
          reviewRequired: true,
          reviewReason: `StarPay order ${String(orderId)} created after the booking left pending`,
        })
        .where('id = :bookingId', { bookingId })
        .execute();
    }

    return result.data;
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

    const notifications: PendingNotification[] = [];

    let outcome: PaymentCallbackOutcome;
    try {
      outcome = await this.dataSource.transaction(async (manager) => {
        const bookings = await manager
          .getRepository(Booking)
          .createQueryBuilder('booking')
          .where('booking.orderNumber = :billRefNo', { billRefNo })
          .orderBy('booking.id', 'ASC')
          .setLock('pessimistic_write')
          .getMany();

        if (bookings.length === 0) {
          return 'unmatched';
        }

        if (bookings.length > 1) {
          for (const duplicate of bookings) {
            await this.flagForReview(
              manager,
              duplicate.id,
              `Payment callback (${status}) matched ${bookings.length} bookings with the same order number`,
            );
          }
          return 'review_required';
        }

        const booking = bookings[0];

        if (status === 'PAID') {
          return this.applyPaidCallback(manager, booking, notifications);
        }

        if (status === 'FAILED') {
          return this.applyFailedCallback(manager, booking);
        }

        await this.flagForReview(
          manager,
          booking.id,
          `Unrecognised payment status "${status}"`,
        );
        return 'review_required';
      });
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
    for (const notification of notifications) {
      sendSMS(notification.phone, notification.message).catch((error) =>
        this.logger.error(
          `Confirmation SMS failed for order ${billRefNo}: ${(error as Error)?.message}`,
        ),
      );
    }

    return { received: true, outcome };
  }

  // ---------------------------------------------------------
  // Payment callback helpers (run inside the callback transaction, with the
  // booking row already locked).
  // ---------------------------------------------------------

  private async applyPaidCallback(
    manager: EntityManager,
    booking: Booking,
    notifications: PendingNotification[],
  ): Promise<PaymentCallbackOutcome> {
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
        manager,
        booking.id,
        `Payment received for ${booking.status} booking`,
      );
      return 'review_required';
    }

    const trip = await manager.findOne(Trip, {
      where: { id: booking.tripId },
      select: { id: true, status: true },
    });

    if (
      !trip ||
      trip.status === TripStatus.CANCELLED ||
      trip.status === TripStatus.COMPLETED
    ) {
      await this.flagForReview(
        manager,
        booking.id,
        `Payment received but the trip is ${trip ? trip.status : 'missing'}`,
      );
      return 'review_required';
    }

    const bookingPassengers = await manager.find(BookingPassenger, {
      where: { bookingId: booking.id },
      relations: ['passenger'],
      order: { id: 'ASC' },
    });

    const seatIds = bookingPassengers.map((item) => item.tripSeatId);

    // Locks only seats that are on the booking's own trip.
    const seats = await this.seatInventory.lockBookingSeats(
      manager,
      booking.tripId,
      seatIds,
    );

    const problem = this.findConfirmationProblem(
      booking,
      bookingPassengers,
      seats,
    );

    if (problem) {
      await this.flagForReview(manager, booking.id, problem);
      return 'review_required';
    }

    // HELD → BOOKED for exactly these seats of this trip owned by this booking.
    await this.seatInventory.confirmSeats(
      manager,
      booking.tripId,
      seatIds,
      booking.id,
    );

    await this.transitionBooking(
      manager,
      booking.id,
      [BookingStatus.PENDING],
      BookingStatus.CONFIRMED,
      { paymentTime: new Date() },
    );

    // Ticket numbers: existing behaviour kept as is. Known defect F04 (all
    // numbers are written to the first passenger; Math.random; no uniqueness)
    // is outside this change.
    for (let i = 0; i < bookingPassengers.length; i++) {
      const ticketNumber = String(Math.floor(Math.random() * 1000000)).padStart(
        6,
        '0',
      );

      await manager.update(
        BookingPassenger,
        { id: bookingPassengers[0].id },
        { ticketNumber },
      );

      notifications.push({
        phone: bookingPassengers[i].passenger.phoneNumber,
        message: `Dear ${bookingPassengers[i].passenger.fullName}. Ticket no. = ${ticketNumber} and seat no. = ${bookingPassengers[i].seatNumber}`,
      });
    }

    return 'confirmed';
  }

  private async applyFailedCallback(
    manager: EntityManager,
    booking: Booking,
  ): Promise<PaymentCallbackOutcome> {
    if (booking.status !== BookingStatus.PENDING) {
      return 'ignored';
    }

    // Decision Q2: release the seats immediately.
    await this.releaseBookingHold(
      manager,
      booking,
      BookingStatus.CANCELLED,
      'Payment failed',
    );

    return 'payment_failed';
  }

  /**
   * Returns why the booking's seats cannot be confirmed, or null if they can.
   * Never "repairs" a mismatch by confirming only some seats.
   */
  private findConfirmationProblem(
    booking: Booking,
    bookingPassengers: BookingPassenger[],
    lockedSeats: TripSeat[],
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
   * no longer held by the booking are left untouched and logged.
   */
  private async releaseBookingHold(
    manager: EntityManager,
    booking: Booking,
    to: BookingStatus.EXPIRED | BookingStatus.CANCELLED,
    reason: string,
  ): Promise<void> {
    const bookingPassengers = await manager.find(BookingPassenger, {
      where: { bookingId: booking.id },
      select: { id: true, tripSeatId: true },
    });

    const seatIds = bookingPassengers.map((item) => item.tripSeatId);

    const released = await this.seatInventory.releaseSeats(
      manager,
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

    await this.transitionBooking(
      manager,
      booking.id,
      [BookingStatus.PENDING],
      to,
      {
        cancellationTime: new Date(),
        cancellationReason: reason,
      },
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
      await this.dataSource.transaction(async (manager) => {
        const booking = await manager
          .getRepository(Booking)
          .createQueryBuilder('booking')
          .where('booking.id = :bookingId', { bookingId })
          .setLock('pessimistic_write')
          .getOne();

        if (!booking || booking.status !== BookingStatus.PENDING) {
          return;
        }

        await this.releaseBookingHold(
          manager,
          booking,
          BookingStatus.CANCELLED,
          reason,
        );
      });
    } catch (error) {
      this.logger.error(
        `Could not release the hold of booking ${bookingId}: ${(error as Error)?.message}`,
      );
    }
  }

  /** Conditional state change; throws (rolling back) if the state moved. */
  private async transitionBooking(
    manager: EntityManager,
    bookingId: string,
    from: BookingStatus[],
    to: BookingStatus,
    fields: BookingTransitionFields = {},
  ): Promise<void> {
    const result = await manager
      .createQueryBuilder()
      .update(Booking)
      .set({ status: to, ...fields })
      .where('id = :bookingId', { bookingId })
      .andWhere('status IN (:...from)', { from })
      .execute();

    if (result.affected !== 1) {
      throw new ConflictException(
        'Booking state changed during the operation. Nothing was saved.',
      );
    }
  }

  private async flagForReview(
    manager: EntityManager,
    bookingId: string,
    reason: string,
  ): Promise<void> {
    await manager
      .createQueryBuilder()
      .update(Booking)
      .set({ reviewRequired: true, reviewReason: reason.slice(0, 500) })
      .where('id = :bookingId', { bookingId })
      .execute();
  }

  private assertTripBookable(status: TripStatus) {
    if (status === TripStatus.CANCELLED || status === TripStatus.COMPLETED) {
      throw new ConflictException(
        'This trip is no longer available for booking',
      );
    }
  }
}
