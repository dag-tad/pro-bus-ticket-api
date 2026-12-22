import { Injectable } from '@nestjs/common';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService) {
    const jwtSecret = config.get<string>('JWT_SECRET');

    if (!jwtSecret) {
      throw new Error('JWT_SECRET is missing');
    }

    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        (req) => {
          return req?.cookies?.access_token;
        },
      ]),
      secretOrKey: jwtSecret,
    });
  }
  async validate(payload: any) {
    return {
      userId: payload.sub,
      role: payload.role,
      realm: payload.realm,
      companyId: payload.companyId,
      // F53: false until a first password is changed (checked by the access guards)
      passwordSet: (payload as { passwordSet?: boolean }).passwordSet,
      // checked by AccessTokenJWTGuard and OTPVerifyJWTGuard (F17)
      purpose: payload.purpose,
    };
  }
}
