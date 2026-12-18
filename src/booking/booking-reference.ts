import { randomInt } from 'crypto';

/**
 * Our own booking reference (audit F26, user decision): BT- and 8 characters
 * without look-alikes (no 0/O, 1/I/L), drawn from a cryptographic source.
 * 31^8 (about 8.5e11) values; the unique index on bookings is the backstop.
 */
export const BOOKING_REFERENCE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const BOOKING_REFERENCE_PATTERN = /^BT-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{8}$/;

export function drawBookingReference(): string {
  let reference = 'BT-';
  for (let i = 0; i < 8; i++) {
    reference +=
      BOOKING_REFERENCE_ALPHABET[randomInt(BOOKING_REFERENCE_ALPHABET.length)];
  }
  return reference;
}
