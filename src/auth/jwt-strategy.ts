import { Injectable } from '@nestjs/common';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';

/** The claims of an access or OTP token (AuthService); OTP tokens carry only sub and purpose. */
type TokenPayload = {
  sub: string;
  role?: string;
  realm?: string;
  companyId?: string | null;
  passwordSet?: boolean;
  purpose?: string;
  sid?: string;
};

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService) {
    const jwtSecret = config.get<string>('JWT_SECRET');

    if (!jwtSecret) {
      throw new Error('JWT_SECRET is missing');
    }

    super({
      // The web sends the access_token cookie; the mobile app, which keeps its
      // tokens in the device's secure storage, sends Authorization: Bearer.
      // The cookie is read first.
      jwtFromRequest: ExtractJwt.fromExtractors([
        (req: { cookies?: Record<string, string> } | undefined) =>
          req?.cookies?.access_token ?? null,
        ExtractJwt.fromAuthHeaderAsBearerToken(),
      ]),
      secretOrKey: jwtSecret,
    });
  }
  validate(payload: TokenPayload) {
    return Promise.resolve({
      userId: payload.sub,
      role: payload.role,
      realm: payload.realm,
      companyId: payload.companyId,
      // F53: false until a first password is changed (checked by the access guards)
      passwordSet: payload.passwordSet,
      // checked by AccessTokenJWTGuard and OTPVerifyJWTGuard (F17)
      purpose: payload.purpose,
      // the session (device) the token belongs to (sessions.ts); ended by logout
      sid: payload.sid,
    });
  }
}
