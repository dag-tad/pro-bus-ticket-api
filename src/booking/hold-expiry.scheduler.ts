import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { BookingService, EXPIRY_BATCH_SIZE } from './booking.service';

/** How often expired seat holds are released (holds last 10 minutes, FR10). */
export const HOLD_EXPIRY_INTERVAL_MS = 60_000;

/** Upper bound of batches per run, so one run cannot go on for ever. */
export const HOLD_EXPIRY_MAX_BATCHES = 50;

/**
 * Releases expired seat holds on a schedule (audit F07), so seats come back even
 * on trips nobody opens. Safe with several app instances: each expired booking
 * is locked with SKIP LOCKED and released once (BookingService.releaseExpiredHolds).
 */
@Injectable()
export class HoldExpiryScheduler {
  private readonly logger = new Logger(HoldExpiryScheduler.name);
  private running = false;

  constructor(private readonly bookings: BookingService) {}

  @Interval('booking-hold-expiry', HOLD_EXPIRY_INTERVAL_MS)
  async run(): Promise<number> {
    // A slow run is not overlapped by the next tick of this instance.
    if (this.running) return 0;
    this.running = true;

    let released = 0;
    try {
      for (let batch = 0; batch < HOLD_EXPIRY_MAX_BATCHES; batch++) {
        const count = await this.bookings.releaseExpiredHolds();
        released += count;
        if (count < EXPIRY_BATCH_SIZE) break;
      }
      if (released > 0) {
        this.logger.log(`Released ${released} expired booking hold(s)`);
      }
    } catch (error) {
      // Logged, not thrown: the next tick tries again.
      this.logger.error(
        `Releasing expired booking holds failed after ${released} release(s): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      this.running = false;
    }
    return released;
  }
}
