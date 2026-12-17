import { randomInt } from 'crypto';

/** Six-digit passenger ticket numbers: 000000–999999 (SRD BV03). */
const TICKET_NUMBER_SPACE = 1_000_000;

/** Upper bound on draws, so a nearly full trip fails loudly instead of looping. */
const MAX_DRAWS_PER_NUMBER = 50;

/** One uniformly random six-digit number from a cryptographic source. */
export function drawTicketNumber(): string {
  return String(randomInt(0, TICKET_NUMBER_SPACE)).padStart(6, '0');
}

/**
 * Picks `count` distinct ticket numbers that are not in `taken` (the numbers
 * already issued on the trip). Numbers are unique per trip (Q9); the caller must
 * hold the trip lock while reading `taken` and writing the result, and the
 * database unique index is the backstop.
 */
export function pickTicketNumbers(
  count: number,
  taken: ReadonlySet<string>,
  draw: () => string = drawTicketNumber,
): string[] {
  const picked = new Set<string>();

  for (let i = 0; i < count; i++) {
    let number: string | undefined;
    for (let attempt = 0; attempt < MAX_DRAWS_PER_NUMBER; attempt++) {
      const candidate = draw();
      if (!taken.has(candidate) && !picked.has(candidate)) {
        number = candidate;
        break;
      }
    }
    if (!number) {
      throw new Error(
        `Could not find a free ticket number after ${MAX_DRAWS_PER_NUMBER} draws`,
      );
    }
    picked.add(number);
  }

  return [...picked];
}
