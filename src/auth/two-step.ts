import { Role } from '../generated/prisma/enums';

/**
 * Roles that always sign in with two steps, a password and then a 6-digit SMS
 * code (user decision 2026-12-31: sales people take money and cancel
 * bookings). For them the account's enable2FA setting cannot switch it off.
 */
export const TWO_STEP_ROLES: readonly Role[] = [Role.SALES];

export const twoStepRequired = (role: string): boolean =>
  TWO_STEP_ROLES.includes(role as Role);

/** Whether a sign-in needs the SMS code: the role demands it, or the account has it on. */
export const needsSignInCode = (user: {
  role: string;
  enable2FA: boolean;
}): boolean => user.enable2FA || twoStepRequired(user.role);
