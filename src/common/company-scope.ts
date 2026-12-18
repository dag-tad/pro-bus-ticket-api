import { ForbiddenException } from '@nestjs/common';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';

/** The signed-in user as the JWT strategy puts it on the request. */
export interface ScopeActor {
  role?: string | null;
  realm?: string | null;
  companyId?: string | null;
}

/**
 * The company whose records the actor may read and change (audit F16, E3):
 * null for a super admin (every company); the actor's own company otherwise.
 * A company user without a company gets 403 rather than an unscoped query.
 */
export function companyScopeOf(actor: ScopeActor): string | null {
  if (
    actor.role === (ROLE.SUPER_ADMIN as string) &&
    actor.realm === (REALM.SYSTEM as string)
  ) {
    return null;
  }
  if (actor.companyId) {
    return actor.companyId;
  }
  throw new ForbiddenException('Your account is not linked to a company.');
}

/** A Prisma `where` fragment for the scope: no filter for a super admin. */
export function companyFilter(companyId: string | null): {
  companyId?: string;
} {
  return companyId ? { companyId } : {};
}
