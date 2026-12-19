import { randomBytes } from 'crypto';

/**
 * The QR credential of one paid seat (audit F30, Q10): 32 random bytes as 64
 * hex characters. The QR code carries only this token; the seat's state in
 * the database decides whether it is still valid.
 */
export function drawBoardingToken(): string {
  return randomBytes(32).toString('hex');
}

/** A boarding token as the QR code gives it: 64 hex characters. */
export const BOARDING_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/**
 * The QR token a passenger may show: only for a paid booking and a seat that
 * is neither cancelled nor boarded.
 */
export function activeQrToken(
  bookingStatus: string,
  seat: {
    boardingToken: string | null;
    cancelledAt: Date | null;
    isBoarded: boolean;
  },
): string | null {
  if (bookingStatus !== 'confirmed' || seat.cancelledAt || seat.isBoarded) {
    return null;
  }
  return seat.boardingToken;
}
