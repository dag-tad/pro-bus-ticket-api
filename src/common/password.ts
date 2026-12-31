/**
 * Rules for a password a user chooses: sign-up, change and reset (user
 * decision 2026-12-31: at least 8). Signing in checks no length, so a
 * password set before this rule still works until it is changed.
 */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 32;
export const PASSWORD_MIN_MESSAGE = `Password must be at least ${PASSWORD_MIN_LENGTH} characters`;
export const PASSWORD_MAX_MESSAGE = `Password must be at most ${PASSWORD_MAX_LENGTH} characters`;
