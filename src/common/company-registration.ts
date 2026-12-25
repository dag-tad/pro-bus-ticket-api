/**
 * Choices of the company registration form (decisions 2026-12-24). The web
 * app shows the same lists; the API accepts nothing else.
 */

/** Banks licensed in Ethiopia a company can be paid into. */
export const ETHIOPIAN_BANKS = [
  'Commercial Bank of Ethiopia',
  'Awash Bank',
  'Dashen Bank',
  'Bank of Abyssinia',
  'Hibret Bank',
  'Wegagen Bank',
  'Nib International Bank',
  'Cooperative Bank of Oromia',
  'Zemen Bank',
  'Bunna Bank',
  'Berhan Bank',
  'Abay Bank',
  'Enat Bank',
  'Oromia Bank',
  'Addis International Bank',
  'Lion International Bank',
  'Tsehay Bank',
  'Amhara Bank',
  'Siinqee Bank',
  'Gadaa Bank',
  'Hijra Bank',
  'Ahadu Bank',
  'Goh Betoch Bank',
  'Development Bank of Ethiopia',
] as const;

/** Account numbers: digits only. */
export const BANK_ACCOUNT_NUMBER = /^\d{8,20}$/;

/** Kinds of verification document a company uploads. */
export const COMPANY_DOCUMENT_TYPES = [
  'Business License',
  'Tax Certificate',
  'TIN Certificate',
  'Transport Operator Permit',
  'Vehicle Insurance Certificate',
] as const;

/** At most this many documents in one registration. */
export const MAX_COMPANY_DOCUMENTS = 10;
