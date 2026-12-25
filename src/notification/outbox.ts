import { Logger } from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import {
  NotificationChannel,
  NotificationKind,
  NotificationStatus,
} from 'src/generated/prisma/enums';
import { normalizeEthiopianPhone } from 'src/common/ethiopian-phone';
import { emailConfigured, sendEmail } from 'src/util/send-email';
import { sendSMS } from 'src/util/send-message';

/**
 * F44 (CLAUDE.md §7.6; decisions 2026-12-21): every SMS is recorded in
 * `notifications`.
 *
 * - Booking messages are written by `queueSms` in the transaction that causes
 *   them (an outbox), so a committed change always has its messages and a
 *   rolled-back one has none. `deliverQueued` sends them right after commit;
 *   the scheduler (`deliverDue`) retries failures: 5 attempts in all, at +1,
 *   +5, +15 and +60 min, then the message is `failed`.
 * - One-time codes and account passwords go through `sendAndLog`: sent at
 *   once, recorded without their text, never retried.
 * - "sent" means the provider accepted the message; there are no delivery
 *   reports.
 * Nothing here throws: a failed send or record is logged (without the text).
 */

/** Anything with the notification table: the Prisma service or a transaction. */
type Db = Prisma.TransactionClient;

export const MAX_SMS_ATTEMPTS = 5;
/** Wait after failed attempt 1, 2, 3, 4 (the 5th failure is final). */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
/**
 * While an attempt is in progress the message is not due: whoever queued or
 * claimed it owns it for this long (a crash in between leaves it for the
 * scheduler afterwards).
 */
export const SEND_LEASE_MS = 2 * 60_000;

const logger = new Logger('Notifications');

export type QueuedKind =
  | typeof NotificationKind.booking
  | typeof NotificationKind.cancellation
  | typeof NotificationKind.schedule_change
  | typeof NotificationKind.broadcast
  | typeof NotificationKind.rating
  | typeof NotificationKind.company_status;

export interface QueuedSms {
  kind: QueuedKind;
  phone: string;
  message: string;
  bookingId?: string | null;
  tripId?: string | null;
  broadcastId?: string | null;
}

/** A queued message, ready to send. */
export interface OutboxItem {
  id: string;
  phone: string;
  message: string;
  attempts: number;
}

/**
 * Writes messages in the caller's transaction, leased to the caller (who sends
 * them with `deliverQueued` after commit). Returns them for that call.
 */
export async function queueSms(
  tx: Db,
  messages: QueuedSms[],
  now = new Date(),
): Promise<OutboxItem[]> {
  if (messages.length === 0) return [];
  return tx.notification.createManyAndReturn({
    data: messages.map((m) => ({
      kind: m.kind,
      phone: normalizeEthiopianPhone(m.phone),
      message: m.message,
      bookingId: m.bookingId ?? null,
      tripId: m.tripId ?? null,
      broadcastId: m.broadcastId ?? null,
      status: NotificationStatus.pending,
      nextAttemptAt: new Date(now.getTime() + SEND_LEASE_MS),
    })),
    select: { id: true, phone: true, message: true, attempts: true },
  }) as Promise<OutboxItem[]>;
}

/** Records one attempt: sent, due again later, or failed for good. */
async function recordAttempt(
  db: Db,
  item: OutboxItem,
  sent: boolean,
  now: Date,
): Promise<void> {
  const attempts = item.attempts + 1;
  const data: Prisma.NotificationUpdateManyMutationInput = sent
    ? {
        status: NotificationStatus.sent,
        attempts,
        sentAt: now,
        nextAttemptAt: null,
        lastError: null,
      }
    : attempts >= MAX_SMS_ATTEMPTS
      ? {
          status: NotificationStatus.failed,
          attempts,
          nextAttemptAt: null,
          lastError: 'The SMS provider did not accept the message.',
        }
      : {
          attempts,
          nextAttemptAt: new Date(
            now.getTime() + RETRY_DELAYS_MS[attempts - 1],
          ),
          lastError: 'The SMS provider did not accept the message.',
        };
  // Only while still pending: a record changed meanwhile is left alone.
  await db.notification.updateMany({
    where: { id: item.id, status: NotificationStatus.pending },
    data,
  });
}

/** Sends the messages at once (in parallel) and records each attempt. */
export async function deliver(db: Db, items: OutboxItem[]): Promise<number> {
  const results = await Promise.all(
    items.map(async (item) => {
      const sent = await sendSMS(item.phone, item.message);
      try {
        await recordAttempt(db, item, sent, new Date());
      } catch (error) {
        logger.error(
          `Could not record SMS attempt ${item.id}: ${(error as Error)?.message}`,
        );
      }
      return sent;
    }),
  );
  const failed = results.filter((sent) => !sent).length;
  if (failed > 0) {
    logger.warn(`${failed} of ${items.length} SMS not accepted; will retry`);
  }
  return results.length - failed;
}

/** After commit: sends what `queueSms` wrote. Never throws. */
export function deliverQueued(db: Db, items: OutboxItem[]): Promise<number> {
  if (items.length === 0) return Promise.resolve(0);
  return deliver(db, items).catch((error) => {
    logger.error(`SMS delivery failed: ${(error as Error)?.message}`);
    return 0;
  });
}

/**
 * The scheduler's step: claims up to `limit` due messages (skipping any another
 * instance holds) by leasing them, then sends them. Returns how many were sent.
 */
export async function deliverDue(
  db: Db,
  limit: number,
  now = new Date(),
): Promise<{ claimed: number; sent: number }> {
  const lease = new Date(now.getTime() + SEND_LEASE_MS);
  const claimed = await db.$queryRaw<OutboxItem[]>`
    UPDATE notifications SET "nextAttemptAt" = ${lease}
    WHERE id IN (
      SELECT id FROM notifications
      WHERE status = 'pending' AND channel = 'sms' AND "nextAttemptAt" <= ${now}
      ORDER BY "nextAttemptAt", id
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED)
    RETURNING id, phone, message, attempts`;
  if (claimed.length === 0) return { claimed: 0, sent: 0 };
  return { claimed: claimed.length, sent: await deliver(db, claimed) };
}

/**
 * One-time codes and account passwords: sent now and recorded without the
 * text; never retried. Returns whether the provider accepted it.
 */
export async function sendAndLog(
  db: Db,
  kind: typeof NotificationKind.code | typeof NotificationKind.password,
  phone: string,
  message: string,
): Promise<boolean> {
  const sent = await sendSMS(phone, message);
  const now = new Date();
  try {
    await db.notification.create({
      data: {
        kind,
        phone: normalizeEthiopianPhone(phone),
        message: null,
        status: sent ? NotificationStatus.sent : NotificationStatus.failed,
        attempts: 1,
        sentAt: sent ? now : null,
        nextAttemptAt: null,
        lastError: sent ? null : 'The SMS provider did not accept the message.',
      },
    });
  } catch (error) {
    logger.error(
      `Could not record a ${kind} SMS: ${(error as Error)?.message}`,
    );
  }
  return sent;
}

/**
 * An email: sent now, recorded with its text, address and the recipient's
 * phone (who it was for), never retried. Returns whether the SMTP server
 * accepted it; without SMTP settings it is recorded as failed.
 */
export async function sendEmailAndLog(
  db: Db,
  kind: QueuedKind,
  to: { email: string; phone: string },
  subject: string,
  text: string,
): Promise<boolean> {
  const sent = await sendEmail(to.email, subject, text);
  const now = new Date();
  try {
    await db.notification.create({
      data: {
        kind,
        channel: NotificationChannel.email,
        email: to.email,
        phone: normalizeEthiopianPhone(to.phone),
        message: text,
        status: sent ? NotificationStatus.sent : NotificationStatus.failed,
        attempts: 1,
        sentAt: sent ? now : null,
        nextAttemptAt: null,
        lastError: sent
          ? null
          : emailConfigured()
            ? 'The mail server did not accept the message.'
            : 'Email is not configured (SMTP settings are missing).',
      },
    });
  } catch (error) {
    logger.error(
      `Could not record a ${kind} email: ${(error as Error)?.message}`,
    );
  }
  return sent;
}
