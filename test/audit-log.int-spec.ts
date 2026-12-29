/**
 * F51 (decisions 2026-12-23): the audit log itself. Entries are written in the
 * action's transaction, the table is append-only, and reading is scoped: the
 * super admin sees every company, a company admin only their own.
 * The entries each action writes are checked in the suites of those actions.
 *
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 */
import { ConfigService } from '@nestjs/config';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'crypto';
import { recordAudit } from 'src/audit/audit-log';
import { AuditLogService } from 'src/audit/audit-log.service';
import { AuditLogQueryDto } from 'src/dto/audit-log.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

let prisma: PrismaService;
let service: AuditLogService;

const companyA = randomUUID();
const companyB = randomUUID();
const admin = randomUUID();
const superAdmin = {
  userId: randomUUID(),
  role: 'SUPER_ADMIN',
  realm: 'SYSTEM',
};
const adminOfA = {
  userId: admin,
  role: 'COMPANY_ADMIN',
  realm: 'TRANSPORT_COMPANY',
  companyId: companyA,
};
const tripOfA = randomUUID();

async function errorOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'no error';
  } catch (error) {
    return (error as Error).message;
  }
}

const query = (value: object) => plainToInstance(AuditLogQueryDto, value);

beforeAll(async () => {
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  prisma = new PrismaService({
    get: () => withoutTls(url),
  } as unknown as ConfigService);
  await prisma.$connect();
  service = new AuditLogService(prisma);

  await recordAudit(prisma, {
    actor: superAdmin,
    action: 'company.status_changed',
    entityType: 'company',
    entityId: companyA,
    companyId: companyA,
    details: { status: 'ACTIVE', rejected: false, skipped: undefined },
  });
  await recordAudit(prisma, {
    actor: adminOfA,
    action: 'trip.cancelled',
    entityType: 'trip',
    entityId: tripOfA,
    companyId: companyA,
  });
  await recordAudit(prisma, {
    actor: null,
    action: 'payment.confirmed',
    entityType: 'booking',
    entityId: randomUUID(),
    companyId: companyB,
  });
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

describe('F51: the audit log', () => {
  it('stores who, what and which company; details without undefined values', async () => {
    const row = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'company.status_changed' },
    });
    expect(row).toMatchObject({
      actorId: superAdmin.userId,
      actorRole: 'SUPER_ADMIN',
      entityType: 'company',
      entityId: companyA,
      companyId: companyA,
      details: { status: 'ACTIVE', rejected: false },
    });
    expect(row.createdAt).toBeInstanceOf(Date);
    // the system (payment gateway) has no actor
    expect(
      await prisma.auditLog.findFirstOrThrow({
        where: { action: 'payment.confirmed' },
        select: { actorId: true, actorRole: true, details: true },
      }),
    ).toEqual({ actorId: null, actorRole: null, details: null });
  });

  it('is append-only: no update, no delete', async () => {
    expect(
      await errorOf(
        () => prisma.$executeRaw`UPDATE audit_logs SET action = 'changed'`,
      ),
    ).toContain('audit_logs is append-only: UPDATE is not allowed');
    expect(
      await errorOf(() => prisma.$executeRaw`DELETE FROM audit_logs`),
    ).toContain('audit_logs is append-only: DELETE is not allowed');
    // the three above and the Chapa fee the gateway_fees migration seeded
    expect(await prisma.auditLog.count()).toBe(4);
  });

  it('an entry is written with its action or not at all', async () => {
    const failed = await errorOf(() =>
      prisma.$transaction(async (tx) => {
        await recordAudit(tx, {
          actor: adminOfA,
          action: 'trip.deleted',
          entityType: 'trip',
          entityId: randomUUID(),
          companyId: companyA,
        });
        throw new Error('the action failed');
      }),
    );
    expect(failed).toBe('the action failed');
    expect(
      await prisma.auditLog.count({ where: { action: 'trip.deleted' } }),
    ).toBe(0);
  });

  it('the super admin reads every company, newest first, or one company', async () => {
    const all = await service.list(superAdmin, query({}));
    expect(all.meta.totalItems).toBe(4);
    expect(all.data.map((r) => r.action)).toEqual([
      'payment.confirmed',
      'trip.cancelled',
      'company.status_changed',
      // seeded by the gateway_fees migration, before the entries above
      'gateway_fee.created',
    ]);
    const onlyB = await service.list(
      superAdmin,
      query({ companyId: companyB }),
    );
    expect(onlyB.data.map((r) => r.action)).toEqual(['payment.confirmed']);
  });

  it('a company admin reads only their own company, whatever the query says', async () => {
    const own = await service.list(adminOfA, query({ companyId: companyB }));
    expect(own.data.map((r) => r.companyId)).toEqual([companyA, companyA]);
    expect(
      await errorOf(() =>
        service.list(
          { role: 'COMPANY_ADMIN', realm: 'TRANSPORT_COMPANY' },
          query({}),
        ),
      ),
    ).toBe('Your account is not linked to a company.');
  });

  it('filters by action, entity, actor and Ethiopian day; checks its input', async () => {
    const byAction = await service.list(
      superAdmin,
      query({ action: 'trip.cancelled' }),
    );
    expect(byAction.data.map((r) => r.entityId)).toEqual([tripOfA]);
    const byEntity = await service.list(
      superAdmin,
      query({ entityType: 'trip', entityId: tripOfA }),
    );
    expect(byEntity.meta.totalItems).toBe(1);
    const byActor = await service.list(superAdmin, query({ actorId: admin }));
    expect(byActor.data.map((r) => r.action)).toEqual(['trip.cancelled']);
    const longAgo = await service.list(
      superAdmin,
      query({ from: '2020-01-01', to: '2020-01-02' }),
    );
    expect(longAgo.meta.totalItems).toBe(0);

    expect(
      await errorOf(() =>
        service.list(superAdmin, query({ companyId: 'not-a-uuid' })),
      ),
    ).toBe('companyId must be a UUID.');
    expect(
      await errorOf(() =>
        service.list(superAdmin, query({ from: '2020-13-45' })),
      ),
    ).toBe('from and to must be real dates.');
    const errors = await validate(
      query({ action: 'made.up', entityType: 'planet', actorId: 'x' }),
    );
    expect(errors.map((e) => e.property).sort()).toEqual([
      'action',
      'actorId',
      'entityType',
    ]);
  });
});
