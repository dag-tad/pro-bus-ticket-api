import type { Prisma } from '../generated/prisma/client';

/**
 * Sign-up consent (decisions 2026-12-31). The sign-up box reads "I agree to
 * Pro-Bus booking terms and SMS boarding notifications": one tick, recorded as
 * two consents so each can be withdrawn or changed on its own later.
 *
 * TERMS_VERSION names the terms text a user agreed to. Change it whenever that
 * text changes; earlier rows keep the version they were given under.
 */
export const TERMS_VERSION = '2026-12-31';

export const CONSENT_KINDS = ['booking_terms', 'sms_notifications'] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

/** Where the user agreed (user_consents.channel). */
export type ConsentChannel = 'web' | 'mobile';

export const CONSENT_REQUIRED_MESSAGE =
  'Agree to the booking terms and SMS boarding notifications to create an account';

/** Records the sign-up consents, in the same transaction as the account. */
export async function recordSignUpConsents(
  tx: Prisma.TransactionClient,
  userId: string,
  channel: ConsentChannel,
): Promise<void> {
  await tx.userConsent.createMany({
    data: CONSENT_KINDS.map((kind) => ({
      userId,
      kind,
      version: TERMS_VERSION,
      channel,
    })),
  });
}
