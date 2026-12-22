// access.guard.ts
import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  ACCESS_KEY,
  AccessRequirements,
} from 'src/decorators/access.decorator';

/** F55: the caller is not told which roles or realms a route needs, nor their own. */
export const ACCESS_DENIED = "You don't have access to this resource.";

@Injectable()
export class AccessGuard implements CanActivate {
  private readonly logger = new Logger(AccessGuard.name);

  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user) {
      throw new UnauthorizedException('User not authenticated');
    }
    // Get access requirements from the route handler or controller
    const requirements =
      this.reflector.get<AccessRequirements>(
        ACCESS_KEY,
        context.getHandler(),
      ) ||
      this.reflector.get<AccessRequirements>(ACCESS_KEY, context.getClass());

    // If no access requirements defined, deny access by default (secure by default)
    if (!requirements) {
      // a route without @RequireAccess is a programming error: visible in the logs only
      this.logger.warn(
        `No access requirements on ${context.getClass().name}.${context.getHandler().name}`,
      );
      throw new ForbiddenException(ACCESS_DENIED);
    }

    const { realms, roles, mode = 'AND' } = requirements;

    // Check if wildcards are used (allow all)
    const isRealmWildcard = realms?.includes('*') || !realms?.length;
    const isRoleWildcard = roles?.includes('*') || !roles?.length;

    // If both are wildcards, allow access without further checks
    if (isRealmWildcard && isRoleWildcard) {
      return true;
    }

    // Check if user exists
    if (!user) {
      throw new ForbiddenException('User not authenticated');
    }

    let realmValid = true;
    let roleValid = true;

    // Check realms requirement (if not wildcard)
    if (realms && realms.length > 0 && !isRealmWildcard) {
      realmValid = user.realm && realms.includes(user.realm);
    }

    // Check roles requirement (if not wildcard)
    if (roles && roles.length > 0 && !isRoleWildcard) {
      roleValid = user.role && roles.includes(user.role);
    }

    let hasAccess: boolean;
    let requiredMessage: string;

    if (mode === 'AND') {
      hasAccess = realmValid && roleValid;
      requiredMessage = `realm in [${realms?.join(', ')}] AND role in [${roles?.join(', ')}]`;
    } else {
      // OR mode
      hasAccess = realmValid || roleValid;
      requiredMessage = `realm in [${realms?.join(', ')}] OR role in [${roles?.join(', ')}]`;
    }

    if (!hasAccess) {
      this.logger.debug(
        `Access denied on ${context.getClass().name}.${context.getHandler().name}: required ${requiredMessage}; caller realm=${user.realm || 'undefined'}, role=${user.role || 'undefined'}`,
      );
      throw new ForbiddenException(ACCESS_DENIED);
    }

    return hasAccess;
  }
}
