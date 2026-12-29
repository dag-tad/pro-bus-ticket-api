import { createParamDecorator, ExecutionContext } from '@nestjs/common';

/**
 * F57: what the access-token guards put on the request (JwtStrategy.validate). It is not a
 * database user: there is no `id`, name or phone; the profile is read with the userId.
 */
export interface AuthUser {
  userId: string;
  role: string;
  realm: string;
  companyId: string | null;
  purpose: string;
  /** false until a first password is changed (F53); absent in older tokens */
  passwordSet?: boolean;
  /** the session (device) the token belongs to (auth/sessions.ts); absent in older tokens */
  sid?: string;
}

/**
 * The signed-in user, or one of its fields: @CurrentUser('userId'). Only AuthUser's keys
 * compile, so a field the token does not carry (such as 'sub' or 'id') is caught.
 */
export const CurrentUser = createParamDecorator(
  (data: keyof AuthUser | undefined, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest<{ user?: AuthUser | null }>();
    const user = request.user;

    if (data && user) {
      return user[data];
    }
    return user;
  },
);
