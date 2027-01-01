import { Prisma } from 'src/generated/prisma/client';

/**
 * F51 (decisions 2026-12-23): the audit log. Each recorded action writes its
 * entry with `recordAudit` inside the action's own transaction, so an action
 * and its entry are committed together or not at all. The table is
 * append-only (a database trigger refuses UPDATE and DELETE).
 *
 * Details hold ids, amounts, statuses and counts. Never names, phone
 * numbers, ID numbers, codes or passwords.
 */
export const AUDIT_ACTIONS = [
  'company.created',
  'company.updated',
  'company.status_changed',
  'company.commission_changed',
  'user.created',
  'user.updated',
  'user.status_changed',
  'user.duty_status_changed',
  'user.license_updated',
  'platform_fee.created',
  'platform_fee.updated',
  'gateway_fee.created',
  'gateway_fee.updated',
  'cancellation_policy.created',
  'cancellation_policy.updated',
  'cancellation_policy.status_changed',
  'rating.hidden',
  'rating.unhidden',
  'broadcast.sent',
  'notification.resent',
  'payment.confirmed',
  'payment.failed',
  'booking.cash_sale',
  'booking.cancel_code_requested',
  'booking.cancelled',
  'booking.ticket_resent',
  'refund.paid',
  'sales_shift.closed',
  'passenger.boarded',
  'trip.conductor_assigned',
  'trip.updated',
  'trip.status_changed',
  'trip.seats_blocked',
  'trip.seats_unblocked',
  'trip.cancelled',
  'trip.departed',
  'trip.completed',
  'trip.deleted',
  'bus_model.status_changed',
  'bus.created',
  'bus.updated',
  'bus.status_changed',
  'bus.driver_assigned',
  'bus.driver_removed',
  'route.created',
  'route.updated',
  'route.status_changed',
  'city.updated',
  'terminal.created',
  'terminal.updated',
  'terminal.status_changed',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const AUDIT_ENTITY_TYPES = [
  'company',
  'user',
  'platform_fee',
  'gateway_fee',
  'cancellation_policy',
  'rating',
  'broadcast',
  'notification',
  'booking',
  'refund',
  'sales_shift',
  'trip',
  'bus_model',
  'bus',
  'route',
  'city',
  'terminal',
] as const;
export type AuditEntityType = (typeof AUDIT_ENTITY_TYPES)[number];

/** Who did it: the signed-in user, or null for the system (gateway, scheduler). */
export interface AuditActor {
  userId?: string | null;
  role?: string | null;
}

type DetailValue = string | number | boolean | null | string[];

export interface AuditEntry {
  actor: AuditActor | null;
  action: AuditAction;
  entityType: AuditEntityType;
  entityId: string;
  companyId?: string | null;
  details?: Record<string, DetailValue | undefined>;
}

type AuditWriter = { auditLog: Prisma.TransactionClient['auditLog'] };

/** Undefined values are left out, so a detail that does not apply is absent. */
function cleanDetails(
  details: AuditEntry['details'],
): Prisma.InputJsonObject | undefined {
  if (!details) return undefined;
  const entries = Object.entries(details).filter(([, v]) => v !== undefined);
  return entries.length > 0
    ? (Object.fromEntries(entries) as Prisma.InputJsonObject)
    : undefined;
}

/** Writes one entry. Pass the action's transaction client. */
export async function recordAudit(
  db: AuditWriter,
  entry: AuditEntry,
): Promise<void> {
  await db.auditLog.create({
    data: {
      actorId: entry.actor?.userId ?? null,
      actorRole: entry.actor?.role ?? null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      companyId: entry.companyId ?? null,
      details: cleanDetails(entry.details),
    },
  });
}

/** A caller given as a user id (older call sites) or as the signed-in user. */
export type ActorRef = string | AuditActor | null | undefined;

export function auditActor(actor: ActorRef): AuditActor | null {
  if (!actor) return null;
  return typeof actor === 'string' ? { userId: actor } : actor;
}

export function actorIdOf(actor: ActorRef): string | undefined {
  return auditActor(actor)?.userId ?? undefined;
}

/** A caller that must be a signed-in user: an id, or the user. */
export type UserRef = string | { userId: string; role?: string | null };

export function userIdOf(actor: UserRef): string {
  return typeof actor === 'string' ? actor : actor.userId;
}
