import { ExecutionContext, Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { assertPasswordSet } from './access-token-jwt.guard';

/**
 * For endpoints open to guests that also serve signed-in users (audit F28):
 * a valid access token sets request.user; no token, an invalid or expired one,
 * or a login OTP token (F17) leaves the request anonymous instead of refusing it.
 * A user who must still change their first password is refused (F53).
 */
@Injectable()
export class OptionalAccessTokenJWTGuard extends AuthGuard('jwt') {
  handleRequest<TUser = unknown>(
    err: unknown,
    user: { purpose?: string; passwordSet?: unknown } | false | null,
    info?: unknown,
    context?: ExecutionContext,
  ): TUser {
    if (err || !user || user.purpose !== 'accessToken') {
      return null as TUser;
    }
    if (context) assertPasswordSet(user, context);
    return user as TUser;
  }
}
