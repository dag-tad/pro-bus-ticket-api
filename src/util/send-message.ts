import { Logger } from '@nestjs/common';
import axios from 'axios';

/** How long to wait for the SMS provider before giving up. */
export const SMS_TIMEOUT_MS = 10_000;

const logger = new Logger('SMS');

/** Only the last two digits, for logs. */
function maskPhone(phone: string): string {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length > 2 ? `…${digits.slice(-2)}` : '…';
}

/** Provider error without request data (the body holds passwords and numbers). */
function describeError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status;
    return status ? `HTTP ${status}` : (error.code ?? error.message);
  }
  return error instanceof Error ? error.message : 'unknown error';
}

/**
 * Sends one SMS. Never throws (audit F09): callers fire it after their own work
 * has committed, often without awaiting it, and a provider error must not
 * become an unhandled rejection that stops the process. Returns whether the
 * provider accepted the message; failures are logged without the message text
 * and with a masked phone number.
 */
export async function sendSMS(to: string, message: string): Promise<boolean> {
  try {
    await axios.post(
      process.env.SMS_URL!,
      {
        sender: process.env.SMS_SHORT_CODE!,
        to,
        message,
      },
      {
        headers: {
          Authorization: process.env.SMS_AUTHORIZATION,
        },
        timeout: SMS_TIMEOUT_MS,
      },
    );
    return true;
  } catch (error) {
    logger.error(`SMS to ${maskPhone(to)} failed: ${describeError(error)}`);
    return false;
  }
}
