import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/**
 * For endpoints open to guests that also serve signed-in users (audit F28):
 * a valid access token sets request.user; no token, an invalid or expired one,
 * or a login OTP token (F17) leaves the request anonymous instead of refusing it.
 */
@Injectable()
export class OptionalAccessTokenJWTGuard extends AuthGuard('jwt') {
  handleRequest<TUser = unknown>(
    err: unknown,
    user: { purpose?: string } | false | null,
  ): TUser {
    if (err || !user || user.purpose !== 'accessToken') {
      return null as TUser;
    }
    return user as TUser;
  }
}
