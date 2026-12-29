/**
 * Gateway fee administration (decisions 2026-12-29): the SUPER_ADMIN manages the
 * processing fee each payment gateway adds at checkout. At most one enabled fee
 * per gateway; the migration seeds Chapa at 2.5 %.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 */
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { CommissionType } from 'src/enums/commission-type.enum';
import { GatewayFeeService } from 'src/gateway-fee/gateway-fee.service';
import { enabledGatewayFee } from 'src/gateway-fee/gateway-fee-rate';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

const ids = { admin: randomUUID(), admin2: randomUUID() };
const admin = { userId: ids.admin, role: 'SUPER_ADMIN' };

let prisma: PrismaService;
let s: GatewayFeeService;
/** The rows the migration seeded, read before any test changes them. */
let seeded: {
  fees: unknown[];
  audit: unknown[];
};

beforeAll(async () => {
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  prisma = new PrismaService({
    get: () => withoutTls(url),
  } as unknown as ConfigService);
  await prisma.$connect();

  const fees = await prisma.gatewayFee.findMany({
    select: {
      id: true,
      gateway: true,
      type: true,
      value: true,
      description: true,
      enabled: true,
      createdById: true,
    },
  });
  seeded = {
    fees: fees.map((f) => ({ ...f, value: f.value.toFixed(2) })),
    audit: await prisma.auditLog.findMany({
      where: { entityType: 'gateway_fee' },
      select: {
        action: true,
        actorId: true,
        actorRole: true,
        entityId: true,
        companyId: true,
        details: true,
      },
    }),
  };

  for (const [id, first, phone] of [
    [ids.admin, 'Ada', '0911000000'],
    [ids.admin2, 'Abebe', '0911000001'],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                         "fanNumber", realm, role, gender, "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${first}, 'Tester', ${`${first.toLowerCase()}@x.test`}, ${phone}, 'hash',
              ARRAY[]::text[], 'FAN', 'SYSTEM'::users_realm_enum, 'SUPER_ADMIN'::users_role_enum,
              'MALE', now(), now())`;
  }
  s = new GatewayFeeService(prisma);
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  await prisma.gatewayFee.deleteMany();
});

async function errorOf(fn: () => Promise<unknown>) {
  try {
    await fn();
    return 'no error';
  } catch (e) {
    const err = e as {
      constructor: { name: string };
      getStatus?: () => number;
    };
    return { error: err.constructor.name, status: err.getStatus?.() };
  }
}

const enabledOf = (gateway: 'chapa' | 'starpay') =>
  prisma.gatewayFee.findMany({
    where: { gateway, enabled: true },
    select: { id: true },
  });

const chapa = (value: number, enabled = false, description = 'Chapa fee') => ({
  gateway: 'chapa' as const,
  type: CommissionType.PERCENTAGE,
  value,
  description,
  enabled,
});

describe('migration seed', () => {
  it('Chapa 2.5 % enabled, created by the system, with its audit entry', () => {
    expect(seeded.fees).toEqual([
      {
        id: expect.any(String) as unknown as string,
        gateway: 'chapa',
        type: 'percentage',
        value: '2.50',
        description: 'Chapa processing fee',
        enabled: true,
        createdById: null,
      },
    ]);
    expect(seeded.audit).toEqual([
      {
        action: 'gateway_fee.created',
        actorId: null,
        actorRole: null,
        entityId: (seeded.fees[0] as { id: string }).id,
        companyId: null,
        details: {
          gateway: 'chapa',
          type: 'percentage',
          value: '2.50',
          enabled: true,
        },
      },
    ]);
  });
});

describe('database rules', () => {
  it('refuses a second enabled fee for one gateway, a negative value and a percentage above 100', async () => {
    await prisma.gatewayFee.create({
      data: { gateway: 'chapa', type: 'percentage', value: 2, enabled: true },
    });
    await expect(
      prisma.gatewayFee.create({
        data: { gateway: 'chapa', type: 'fixed', value: 5, enabled: true },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // Another gateway may have its own enabled fee.
    await prisma.gatewayFee.create({
      data: { gateway: 'starpay', type: 'fixed', value: 5, enabled: true },
    });
    for (const data of [
      { type: 'fixed' as const, value: -1 },
      { type: 'percentage' as const, value: 100.01 },
    ]) {
      await expect(
        prisma.$executeRaw`
          INSERT INTO gateway_fees (gateway, type, value)
          VALUES ('chapa', ${data.type}::transport_companies_commissiontype_enum, ${data.value})`,
      ).rejects.toThrow(/CHK_gateway_fees_value/);
    }
  });
});

describe('create', () => {
  it('stores the fee with its creator and returns the value as money', async () => {
    const fee = await s.create(chapa(2.5, true, '  Chapa rate '), ids.admin);
    expect(fee).toMatchObject({
      gateway: 'chapa',
      type: 'percentage',
      value: '2.50',
      description: 'Chapa rate',
      enabled: true,
      createdById: ids.admin,
      updatedById: null,
    });
  });

  it('enabling a new fee disables the other enabled fee of the same gateway only', async () => {
    const chapa1 = await s.create(chapa(2.5, true), ids.admin);
    const star = await s.create(
      {
        gateway: 'starpay',
        type: CommissionType.FIXED,
        value: 10,
        description: 'StarPay fee',
        enabled: true,
      },
      ids.admin,
    );
    const chapa2 = await s.create(chapa(3, true), ids.admin2);

    expect(await enabledOf('chapa')).toEqual([{ id: chapa2.id }]);
    expect(await enabledOf('starpay')).toEqual([{ id: star.id }]);
    expect(
      await prisma.gatewayFee.findUniqueOrThrow({
        where: { id: chapa1.id },
        select: { enabled: true, updatedById: true },
      }),
    ).toEqual({ enabled: false, updatedById: ids.admin2 });
  });

  it('rejects a percentage above 100 and a negative value; a fixed fee above 100 ETB is fine', async () => {
    expect(await errorOf(() => s.create(chapa(100.01), ids.admin))).toEqual({
      error: 'BadRequestException',
      status: 400,
    });
    expect(
      await errorOf(() =>
        s.create({ ...chapa(-1), type: CommissionType.FIXED }, ids.admin),
      ),
    ).toEqual({ error: 'BadRequestException', status: 400 });
    expect(
      await errorOf(() =>
        s.create({ ...chapa(150), type: CommissionType.FIXED }, ids.admin),
      ),
    ).toBe('no error');
    expect(await prisma.gatewayFee.count()).toBe(1);
  });

  it('several admins enabling a fee for one gateway at once: one stays enabled, the others win later or get 409', async () => {
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map((n) => s.create(chapa(n, true), ids.admin)),
    );
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as { getStatus?: () => number }).getStatus?.()).toBe(
          409,
        );
      }
    }
    expect(await enabledOf('chapa')).toHaveLength(1);
  });
});

describe('update', () => {
  it('changes the value and records who changed it; the gateway stays', async () => {
    const fee = await s.create(chapa(2.5), ids.admin);
    const updated = await s.update(
      fee.id,
      { value: 2.75, description: 'New rate' },
      ids.admin2,
    );
    expect(updated).toMatchObject({
      gateway: 'chapa',
      type: 'percentage',
      value: '2.75',
      description: 'New rate',
      updatedById: ids.admin2,
    });
  });

  it('enabling a fee disables the other one of its gateway; disabling leaves none', async () => {
    const a = await s.create(chapa(2.5, true), ids.admin);
    const b = await s.create(chapa(3), ids.admin);
    await s.update(b.id, { enabled: true }, ids.admin);
    expect(await enabledOf('chapa')).toEqual([{ id: b.id }]);
    expect(await enabledGatewayFee(prisma, 'chapa')).toMatchObject({
      type: 'percentage',
    });

    await s.update(b.id, { enabled: false }, ids.admin);
    expect(await enabledOf('chapa')).toEqual([]);
    expect(await enabledGatewayFee(prisma, 'chapa')).toBeNull();
    expect(a.id).not.toBe(b.id);
  });

  it('validates the resulting type and value together', async () => {
    const fee = await s.create(
      { ...chapa(150), type: CommissionType.FIXED },
      ids.admin,
    );
    expect(
      await errorOf(() =>
        s.update(fee.id, { type: CommissionType.PERCENTAGE }, ids.admin),
      ),
    ).toEqual({ error: 'BadRequestException', status: 400 });
    expect(
      await s.update(
        fee.id,
        { type: CommissionType.PERCENTAGE, value: 3 },
        ids.admin,
      ),
    ).toMatchObject({ type: 'percentage', value: '3.00' });
  });

  it('an unknown id is 404', async () => {
    expect(
      await errorOf(() => s.update(randomUUID(), { value: 1 }, ids.admin)),
    ).toEqual({ error: 'NotFoundException', status: 404 });
  });
});

describe('findAll', () => {
  it('by gateway (StarPay first, as the enum orders them), the enabled fee first', async () => {
    const c1 = await s.create(chapa(2), ids.admin);
    const c2 = await s.create(chapa(2.5, true), ids.admin);
    const sp = await s.create(
      {
        gateway: 'starpay',
        type: CommissionType.FIXED,
        value: 5,
        description: 'StarPay',
      },
      ids.admin,
    );
    expect((await s.findAll()).map((f) => f.id)).toEqual([sp.id, c2.id, c1.id]);
  });
});

describe('audit log', () => {
  it('records a create and an update with the actor; no company', async () => {
    const fee = await s.create(chapa(2.5, true), admin);
    await s.update(fee.id, { value: 3 }, admin);
    expect(
      await prisma.auditLog.findMany({
        where: { entityId: fee.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          action: true,
          actorId: true,
          actorRole: true,
          entityType: true,
          companyId: true,
          details: true,
        },
      }),
    ).toEqual([
      {
        action: 'gateway_fee.created',
        actorId: ids.admin,
        actorRole: 'SUPER_ADMIN',
        entityType: 'gateway_fee',
        companyId: null,
        details: {
          gateway: 'chapa',
          type: 'percentage',
          value: '2.50',
          enabled: true,
        },
      },
      {
        action: 'gateway_fee.updated',
        actorId: ids.admin,
        actorRole: 'SUPER_ADMIN',
        entityType: 'gateway_fee',
        companyId: null,
        details: {
          gateway: 'chapa',
          type: 'percentage',
          value: '3.00',
          enabled: true,
        },
      },
    ]);
  });

  it('keeps a note in the audit entry only; a blank note is left out', async () => {
    const fee = await s.create(chapa(2.5, true), admin);
    await s.update(fee.id, { enabled: false, note: '  Chapa outage ' }, admin);
    await s.update(fee.id, { enabled: true, note: '   ' }, admin);
    const updates = await prisma.auditLog.findMany({
      where: { entityId: fee.id, action: 'gateway_fee.updated' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { details: true },
    });
    expect(updates.map((u) => u.details)).toEqual([
      {
        gateway: 'chapa',
        type: 'percentage',
        value: '2.50',
        enabled: false,
        note: 'Chapa outage',
      },
      { gateway: 'chapa', type: 'percentage', value: '2.50', enabled: true },
    ]);
  });

  it('a fee switched off because another was enabled gets an entry naming the new one', async () => {
    const first = await s.create(chapa(2.5, true), admin);
    const second = await s.create(chapa(3, true), admin);
    expect(
      (
        await prisma.auditLog.findMany({
          where: { entityId: first.id },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: { details: true },
        })
      ).map((e) => e.details),
    ).toEqual([
      { gateway: 'chapa', type: 'percentage', value: '2.50', enabled: true },
      {
        gateway: 'chapa',
        type: 'percentage',
        value: '2.50',
        enabled: false,
        replacedBy: second.id,
      },
    ]);
  });
});
