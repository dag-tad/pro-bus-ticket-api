import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaService } from 'src/prisma/prisma.service';
import { deliverDue } from './outbox';

/** How often due SMS are (re)sent. */
export const NOTIFICATION_INTERVAL_MS = 30_000;
/** Messages claimed per batch, and batches per run at most. */
export const NOTIFICATION_BATCH_SIZE = 100;
export const NOTIFICATION_MAX_BATCHES = 10;

/**
 * F44: sends SMS that are due: retries of failed attempts, broadcasts, and any
 * message whose sender stopped before sending it. Safe with several app
 * instances: messages are claimed with SKIP LOCKED and a short lease.
 */
@Injectable()
export class NotificationScheduler {
  private readonly logger = new Logger(NotificationScheduler.name);
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  @Interval('sms-outbox', NOTIFICATION_INTERVAL_MS)
  async run(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    let claimed = 0;
    try {
      for (let batch = 0; batch < NOTIFICATION_MAX_BATCHES; batch++) {
        const result = await deliverDue(this.prisma, NOTIFICATION_BATCH_SIZE);
        sent += result.sent;
        claimed += result.claimed;
        if (result.claimed < NOTIFICATION_BATCH_SIZE) break;
      }
      if (claimed > 0) {
        this.logger.log(`SMS outbox: ${sent} of ${claimed} sent`);
      }
    } catch (error) {
      this.logger.error(
        `SMS outbox run failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.running = false;
    }
    return sent;
  }
}
