import {
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { Observable } from 'rxjs';
import { ALLOW_PENDING_PASSWORD_KEY } from 'src/decorators/allow-pending-password.decorator';

export const CHANGE_PASSWORD_FIRST = 'Change your password first.';

/**
 * F53: a user who must still change their first password (passwordSet false) reaches
 * only the routes marked @AllowPendingPassword().
 */
export function assertPasswordSet(
  user: { passwordSet?: unknown },
  context: ExecutionContext,
): void {
  if (user.passwordSet !== false) return;
  const allowed = new Reflector().getAllAndOverride<boolean>(
    ALLOW_PENDING_PASSWORD_KEY,
    [context.getHandler(), context.getClass()],
  );
  if (!allowed) {
    throw new ForbiddenException(CHANGE_PASSWORD_FIRST);
  }
}

@Injectable()
export class AccessTokenJWTGuard extends AuthGuard('jwt') {
  canActivate(
    context: ExecutionContext,
  ): boolean | Promise<boolean> | Observable<boolean> {
    return super.canActivate(context);
  }

  handleRequest<TUser = any>(
    err: any,
    user: any,
    info: any,
    context: ExecutionContext,
    status?: any,
  ): TUser {
    if (err || !user) {
      throw err || new UnauthorizedException();
    }
    // A login OTP token (2FA pending) is not an access token (F17).
    if (user.purpose !== 'accessToken') {
      throw new UnauthorizedException();
    }
    assertPasswordSet(user as { passwordSet?: unknown }, context);

    return user;
  }
}
