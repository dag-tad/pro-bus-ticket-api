import type Redis from 'ioredis';

/**
 * Sign-in sessions (decision 2026-12-29): one per signed-in device. Each
 * sign-in gets its own session id (`sid`) and refresh token, so signing in on
 * the web does not end the phone's session, and signing out ends only the
 * device that signs out.
 *
 * Ending every session of a user at once (password change or reset, account
 * disabled, role change) bumps the user's session epoch: a refresh token
 * carries the epoch it was issued in, and one from an older epoch is refused.
 * The epoch key never expires, so the counter only grows; it is a few bytes
 * per user whose sessions were ever ended.
 *
 * Access tokens are not looked up: they stay valid until they expire (minutes).
 */

/** Refresh token lifetime (seconds): 7 days. */
export const REFRESH_TTL_S = 604800;

/** The refresh token of one session (one device). */
export const sessionKey = (userId: string, sid: string) =>
  `auth:refreshToken:user:${userId}:session:${sid}`;

/** The user's session epoch: refresh tokens of an older epoch are refused. */
export const sessionEpochKey = (userId: string) =>
  `auth:sessionEpoch:user:${userId}`;

/** A pending 2FA sign-in code of the user (F17). */
export const loginOtpKey = (userId: string) => `auth:otp:user:${userId}`;

/** Keys of the single-session scheme before 2026-12-29, removed when sessions end. */
const legacySessionKeys = (userId: string) => [
  `auth:refreshToken:user:${userId}`,
  `auth:accessToken:user:${userId}`,
];

/** The user's current session epoch (0 until a first end-all). */
export async function currentSessionEpoch(
  redis: Redis,
  userId: string,
): Promise<number> {
  return Number((await redis.get(sessionEpochKey(userId))) ?? 0);
}

/**
 * Ends every session of the user, on every device, and any pending 2FA
 * sign-in. Their refresh tokens are refused from now on; access tokens
 * already issued expire on their own within minutes.
 */
export async function endAllSessions(
  redis: Redis,
  userId: string,
): Promise<void> {
  await redis.incr(sessionEpochKey(userId));
  await redis.del(loginOtpKey(userId), ...legacySessionKeys(userId));
}
