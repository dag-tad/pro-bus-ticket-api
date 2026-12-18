import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import type { Request } from 'express';
import { ExtractJwt, Strategy } from 'passport-jwt';

const extractRefreshToken = ExtractJwt.fromExtractors([
  (req: Request) =>
    (req?.cookies as Record<string, string> | undefined)?.refresh_token ?? null,
  (req: Request) => {
    const header = req?.headers?.refresh_token;
    return typeof header === 'string' ? header : null;
  },
  ExtractJwt.fromAuthHeaderAsBearerToken(),
]);

/**
 * Checks the refresh token's signature and purpose. Whether it is still the
 * user's current token is decided by AuthService.refreshToken (F18), which
 * gets the token itself as `token`.
 */
@Injectable()
export class RefreshJwtStrategy extends PassportStrategy(
  Strategy,
  'jwt-refresh',
) {
  constructor() {
    super({
      jwtFromRequest: extractRefreshToken,
      secretOrKey: process.env.JWT_REFRESH_SECRET!,
      ignoreExpiration: false,
      passReqToCallback: true,
    });
  }

  validate(req: Request, payload: { sub?: string; purpose?: string }) {
    if (payload.purpose !== 'refreshToken' || !payload.sub) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    return { ...payload, token: extractRefreshToken(req) };
  }
}
