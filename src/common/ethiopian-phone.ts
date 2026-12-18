/**
 * Ethiopian mobile numbers (audit F26, user decision): 09xxxxxxxx or 07xxxxxxxx,
 * or the same number as +2519xxxxxxxx / +2517xxxxxxxx.
 */
export const ETHIOPIAN_MOBILE = /^(?:0[79]\d{8}|\+251[79]\d{8})$/;

export const ETHIOPIAN_MOBILE_MESSAGE =
  'must be an Ethiopian mobile number such as 0911223344 or +251911223344';

/**
 * One spelling per number, so the same person is matched however the number was
 * typed: +2519xxxxxxxx becomes 09xxxxxxxx. Anything that is not an Ethiopian
 * mobile number is only trimmed.
 */
export function normalizeEthiopianPhone(phone: string): string {
  const value = phone.trim();
  if (!ETHIOPIAN_MOBILE.test(value)) return value;
  return value.startsWith('+251') ? `0${value.slice(4)}` : value;
}

/**
 * Every spelling a stored number may have for this input (as typed, 09…, +2519…),
 * for lookups against rows saved before numbers were normalized.
 */
export function phoneSpellings(phone: string): string[] {
  const typed = phone.trim();
  const local = normalizeEthiopianPhone(typed);
  const spellings = new Set([typed, local]);
  if (ETHIOPIAN_MOBILE.test(local)) spellings.add(`+251${local.slice(1)}`);
  return [...spellings];
}
