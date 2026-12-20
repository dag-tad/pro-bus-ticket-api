/**
 * The platform's time convention (audit F36, Q19, user decisions 2026-12-19):
 *
 * - Every timestamp is stored as an instant (`timestamptz`) and returned as ISO
 *   UTC (`…Z`); clients convert it for display.
 * - A date-time typed without an offset (the company form sends
 *   `YYYY-MM-DDTHH:MM`) is Ethiopian time, Africa/Addis_Ababa. One with `Z` or
 *   `±HH:MM` is taken as given.
 * - A calendar day in a filter (trip search, buses, sales trips and dashboard)
 *   runs from 00:00 to 24:00 Ethiopian time.
 *
 * Africa/Addis_Ababa is UTC+03:00 all year (no daylight saving), so a fixed
 * offset is exact.
 */
export const PLATFORM_TIME_ZONE = 'Africa/Addis_Ababa';
export const ETHIOPIAN_UTC_OFFSET = '+03:00';
const OFFSET_MS = 3 * 60 * 60 * 1000;

/** `YYYY-MM-DDTHH:MM`, optional `:SS`, optional `Z` or `±HH:MM`. */
export const LOCAL_DATE_TIME =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?$/;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** True when `day` (YYYY-MM-DD) names a real calendar day (no 2026-02-30). */
function isCalendarDay(day: string): boolean {
  if (!DAY.test(day)) return false;
  const date = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
}

/**
 * The instant of a trip date-time from the API. Without an offset it is read as
 * Ethiopian time. Returns null for anything else, or an impossible date or time.
 */
export function parsePlatformDateTime(text: unknown): Date | null {
  if (typeof text !== 'string') return null;
  const match = LOCAL_DATE_TIME.exec(text);
  if (!match) return null;
  const [, day, hours, minutes, seconds = '00', offset] = match;
  if (!isCalendarDay(day) || +hours > 23 || +minutes > 59 || +seconds > 59) {
    return null;
  }
  const date = new Date(
    `${day}T${hours}:${minutes}:${seconds}${offset ?? ETHIOPIAN_UTC_OFFSET}`,
  );
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The Ethiopian calendar day (YYYY-MM-DD) an instant falls on. */
export function ethiopianDayOf(instant: Date): string {
  return new Date(instant.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * The day a client sent: `YYYY-MM-DD` as is, otherwise any date string with
 * its own offset (e.g. a browser's `Date.toString()`) by the Ethiopian day of
 * that instant. Null when it is not a date.
 */
export function ethiopianDayFrom(text: unknown): string | null {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const value = text.trim();
  if (DAY.test(value)) return isCalendarDay(value) ? value : null;
  const prefix = /^(\d{4}-\d{2}-\d{2})T/.exec(value);
  if (prefix && !/(Z|[+-]\d{2}:?\d{2})$/.test(value)) {
    // a date-time without an offset is already Ethiopian time
    return isCalendarDay(prefix[1]) ? prefix[1] : null;
  }
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? null : ethiopianDayOf(instant);
}

/** Start and end (inclusive) of Ethiopian days `from`..`to` (YYYY-MM-DD). */
export function ethiopianDayRange(
  from: string,
  to: string = from,
): { gte: Date; lte: Date } {
  return {
    gte: new Date(`${from}T00:00:00.000${ETHIOPIAN_UTC_OFFSET}`),
    lte: new Date(`${to}T23:59:59.999${ETHIOPIAN_UTC_OFFSET}`),
  };
}
