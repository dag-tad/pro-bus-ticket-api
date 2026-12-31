import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/redis/redis.provider';
import { normalizeEthiopianPhone } from 'src/common/ethiopian-phone';

/**
 * My bookings without an account (user decisions 2026-12-29): once a phone is
 * proven with an SMS code, a session of GUEST_SESSION_TTL_S seconds lets it
 * list its bookings, cancel those it is the contact phone of, and resend
 * tickets. The token is 32 random bytes; Redis keeps only its SHA-256 and the
 * phone, so a leaked key list gives no token. Not a JWT, so it can never pass
 * for an access token.
 */
export const GUEST_SESSION_TTL_S = 1800;

/**
 * The header the token travels in: sent by the web app's server (never the
 * browser) and by the mobile app, which keeps it in the device's secure storage.
 */
export const GUEST_SESSION_HEADER = 'x-guest-session';

export const GUEST_SESSION_ENDED =
  'Your booking session has ended. Verify your phone again.';

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

const sessionKey = (token: string) =>
  `booking:guest-session:${createHash('sha256').update(token).digest('hex')}`;

@Injectable()
export class GuestSessions {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async create(phone: string): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(32).toString('hex');
    await this.redis.set(
      sessionKey(token),
      normalizeEthiopianPhone(phone),
      'EX',
      GUEST_SESSION_TTL_S,
    );
    return {
      token,
      expiresAt: new Date(Date.now() + GUEST_SESSION_TTL_S * 1000),
    };
  }

  /** The session's phone, or null when the token is unknown or expired. */
  async phoneOf(token: unknown): Promise<string | null> {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return null;
    return this.redis.get(sessionKey(token));
  }

  async end(token: unknown): Promise<void> {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return;
    await this.redis.del(sessionKey(token));
  }
}

type GuestRequest = {
  headers: Record<string, string | string[] | undefined>;
  guestPhone?: string;
};

/** Refuses a request without a live guest session; sets request.guestPhone. */
@Injectable()
export class GuestSessionGuard implements CanActivate {
  constructor(private readonly sessions: GuestSessions) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<GuestRequest>();
    const phone = await this.sessions.phoneOf(
      request.headers[GUEST_SESSION_HEADER],
    );
    if (!phone) {
      throw new UnauthorizedException(GUEST_SESSION_ENDED);
    }
    request.guestPhone = phone;
    return true;
  }
}

/** The phone a guest session proved (after GuestSessionGuard). */
export const GuestPhone = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string =>
    context.switchToHttp().getRequest<GuestRequest>().guestPhone ?? '',
);

/** The guest session token as sent, for sign-out. */
export const GuestSessionToken = createParamDecorator(
  (_data: unknown, context: ExecutionContext): unknown =>
    context.switchToHttp().getRequest<GuestRequest>().headers[
      GUEST_SESSION_HEADER
    ],
);
