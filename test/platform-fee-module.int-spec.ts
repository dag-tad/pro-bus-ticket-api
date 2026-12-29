/**
 * Platform fee administration (audit F05, SRD AD02): the SUPER_ADMIN manages the
 * passenger service fees that bookings charge. At most one enabled fee per scope
 * (global, or one company).
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 */
import { randomUUID } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { CommissionType } from 'src/enums/commission-type.enum';
import { PlatformFeeService } from 'src/platform-fee/platform-fee.service';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

const ids = {
  admin: randomUUID(),
  admin2: randomUUID(),
  company1: randomUUID(),
  company2: randomUUID(),
};

let prisma: PrismaService;
let s: PlatformFeeService;

beforeAll(async () => {
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  prisma = new PrismaService({
    get: () => withoutTls(url),
  } as unknown as ConfigService);
  await prisma.$connect();

  for (const [id, name, lic] of [
    [ids.company1, 'Selam Bus', 'LIC-1'],
    [ids.company2, 'Sky Bus', 'LIC-2'],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "phoneNumber", region, city,
                                       status, "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${lic}, ${name}, '0911111111', 'Addis Ababa', 'Addis Ababa',
              'ACTIVE', now(), now())`;
  }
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
  s = new PlatformFeeService(prisma);
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(async () => {
  await prisma.platformFee.deleteMany();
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

const enabledIn = (companyId: string | null) =>
  prisma.platformFee.findMany({
    where: { companyId, enabled: true },
    select: { id: true },
  });

describe('create', () => {
  it('stores the fee with its creator and returns the value as money', async () => {
    const fee = await s.create(
      {
        type: CommissionType.PERCENTAGE,
        value: 7.5,
        description: 'Service fee',
        enabled: true,
      },
      ids.admin,
    );
    expect(fee).toMatchObject({
      type: 'percentage',
      value: '7.50',
      description: 'Service fee',
      enabled: true,
      companyId: null,
      createdById: ids.admin,
    });
  });

  it('a company fee carries the company name', async () => {
    const fee = await s.create(
      {
        type: CommissionType.FIXED,
        value: 20,
        companyId: ids.company1,
      },
      ids.admin,
    );
    expect(fee).toMatchObject({
      value: '20.00',
      enabled: false,
      company: { id: ids.company1, name: 'Selam Bus' },
    });
  });

  it('enabling a new fee disables the other enabled fee of the same scope only', async () => {
    const global1 = await s.create(
      { type: CommissionType.PERCENTAGE, value: 5, enabled: true },
      ids.admin,
    );
    const company = await s.create(
      {
        type: CommissionType.FIXED,
        value: 20,
        companyId: ids.company1,
        enabled: true,
      },
      ids.admin,
    );
    const global2 = await s.create(
      { type: CommissionType.PERCENTAGE, value: 7.5, enabled: true },
      ids.admin2,
    );

    expect(await enabledIn(null)).toEqual([{ id: global2.id }]);
    expect(await enabledIn(ids.company1)).toEqual([{ id: company.id }]);
    expect(
      await prisma.platformFee.findUniqueOrThrow({
        where: { id: global1.id },
        select: { enabled: true, updatedById: true },
      }),
    ).toEqual({ enabled: false, updatedById: ids.admin2 });
  });

  it('rejects an unknown company, a percentage above 100 and a negative value', async () => {
    expect(
      await errorOf(() =>
        s.create(
          { type: CommissionType.FIXED, value: 1, companyId: randomUUID() },
          ids.admin,
        ),
      ),
    ).toEqual({ error: 'NotFoundException', status: 404 });
    expect(
      await errorOf(() =>
        s.create({ type: CommissionType.PERCENTAGE, value: 100.01 }, ids.admin),
      ),
    ).toEqual({ error: 'BadRequestException', status: 400 });
    expect(
      await errorOf(() =>
        s.create({ type: CommissionType.FIXED, value: -1 }, ids.admin),
      ),
    ).toEqual({ error: 'BadRequestException', status: 400 });
    // A fixed fee above 100 ETB is fine.
    expect(
      await errorOf(() =>
        s.create({ type: CommissionType.FIXED, value: 150 }, ids.admin),
      ),
    ).toBe('no error');
    expect(await prisma.platformFee.count()).toBe(1);
  });

  it('two admins enabling a fee in the same scope at once: one wins, the other gets 409 or wins later', async () => {
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map((n) =>
        s.create(
          { type: CommissionType.PERCENTAGE, value: n, enabled: true },
          ids.admin,
        ),
      ),
    );
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as { getStatus?: () => number }).getStatus?.()).toBe(
          409,
        );
      }
    }
    expect(await enabledIn(null)).toHaveLength(1);
  });
});

describe('update', () => {
  it('changes the value and records who changed it; the scope cannot change', async () => {
    const fee = await s.create(
      { type: CommissionType.PERCENTAGE, value: 5, companyId: ids.company1 },
      ids.admin,
    );
    const updated = await s.update(
      fee.id,
      { value: 6.25, description: 'New rate' },
      ids.admin2,
    );
    expect(updated).toMatchObject({
      type: 'percentage',
      value: '6.25',
      description: 'New rate',
      companyId: ids.company1,
      updatedById: ids.admin2,
    });
  });

  it('enabling a fee disables the other one in its scope', async () => {
    const a = await s.create(
      { type: CommissionType.FIXED, value: 10, enabled: true },
      ids.admin,
    );
    const b = await s.create(
      { type: CommissionType.FIXED, value: 15 },
      ids.admin,
    );
    await s.update(b.id, { enabled: true }, ids.admin);
    expect(await enabledIn(null)).toEqual([{ id: b.id }]);

    // Disabling leaves the scope with no fee.
    await s.update(b.id, { enabled: false }, ids.admin);
    expect(await enabledIn(null)).toEqual([]);
    expect(a.id).not.toBe(b.id);
  });

  it('validates the resulting type and value together', async () => {
    const fee = await s.create(
      { type: CommissionType.FIXED, value: 150 },
      ids.admin,
    );
    // Switching to a percentage keeps 150: too high.
    expect(
      await errorOf(() =>
        s.update(fee.id, { type: CommissionType.PERCENTAGE }, ids.admin),
      ),
    ).toEqual({ error: 'BadRequestException', status: 400 });
    expect(
      await s.update(
        fee.id,
        { type: CommissionType.PERCENTAGE, value: 15 },
        ids.admin,
      ),
    ).toMatchObject({ type: 'percentage', value: '15.00' });
  });

  it('an unknown id is 404', async () => {
    expect(
      await errorOf(() => s.update(randomUUID(), { value: 1 }, ids.admin)),
    ).toEqual({ error: 'NotFoundException', status: 404 });
  });
});

describe('findAll', () => {
  it('global fees first; a company id narrows the list', async () => {
    const c2 = await s.create(
      { type: CommissionType.FIXED, value: 5, companyId: ids.company2 },
      ids.admin,
    );
    const g = await s.create(
      { type: CommissionType.PERCENTAGE, value: 5 },
      ids.admin,
    );
    const all = await s.findAll();
    expect(all.map((f) => f.id)).toEqual([g.id, c2.id]);
    expect((await s.findAll(ids.company2)).map((f) => f.id)).toEqual([c2.id]);
    expect(await s.findAll(ids.company1)).toEqual([]);
  });
});

describe('findEffective: the fee a company admin sees (user decision 2026-12-28)', () => {
  it('no enabled fee anywhere is "none"', async () => {
    await s.create({ type: CommissionType.FIXED, value: 9 }, ids.admin);
    expect(await s.findEffective(ids.company1)).toEqual({
      source: 'none',
      fee: null,
    });
  });

  it('the enabled platform fee applies when the company has none of its own', async () => {
    await s.create(
      { type: CommissionType.PERCENTAGE, value: 5, enabled: true },
      ids.admin,
    );
    // Another company's fee and a disabled own fee do not count.
    await s.create(
      {
        type: CommissionType.FIXED,
        value: 30,
        companyId: ids.company2,
        enabled: true,
      },
      ids.admin,
    );
    await s.create(
      { type: CommissionType.FIXED, value: 40, companyId: ids.company1 },
      ids.admin,
    );
    expect(await s.findEffective(ids.company1)).toMatchObject({
      source: 'platform',
      fee: { type: 'percentage', value: '5.00' },
    });
  });

  it("the company's own enabled fee wins over the platform fee", async () => {
    await s.create(
      { type: CommissionType.PERCENTAGE, value: 5, enabled: true },
      ids.admin,
    );
    await s.create(
      {
        type: CommissionType.FIXED,
        value: 25,
        description: 'Selam rate',
        companyId: ids.company1,
        enabled: true,
      },
      ids.admin,
    );
    const effective = await s.findEffective(ids.company1);
    expect(effective).toMatchObject({
      source: 'company',
      fee: { type: 'fixed', value: '25.00', description: 'Selam rate' },
    });
    // Only what the company needs: no ids or other companies' data.
    expect(Object.keys(effective.fee ?? {}).sort()).toEqual([
      'description',
      'type',
      'updatedAt',
      'value',
    ]);
  });
});

describe('F51: platform fee changes are in the audit log', () => {
  it('records a create and an update with the actor, the fee and its company', async () => {
    const admin = { userId: ids.admin, role: 'SUPER_ADMIN' };
    const fee = await s.create(
      {
        type: CommissionType.FIXED,
        value: 20,
        companyId: ids.company1,
        enabled: true,
      },
      admin,
    );
    await s.update(fee.id, { value: 25 }, admin);
    expect(
      await prisma.auditLog.findMany({
        where: { entityId: fee.id },
        orderBy: { createdAt: 'asc' },
        select: {
          action: true,
          actorId: true,
          actorRole: true,
          entityType: true,
          companyId: true,
        },
      }),
    ).toEqual(
      ['platform_fee.created', 'platform_fee.updated'].map((action) => ({
        action,
        actorId: ids.admin,
        actorRole: 'SUPER_ADMIN',
        entityType: 'platform_fee',
        companyId: ids.company1,
      })),
    );
  });

  it('a note given with an update is kept in its audit entry only (decision 2026-12-28)', async () => {
    const admin = { userId: ids.admin, role: 'SUPER_ADMIN' };
    const fee = await s.create(
      { type: CommissionType.FIXED, value: 20, enabled: true },
      admin,
    );
    await s.update(
      fee.id,
      { enabled: false, note: '  Paused for the holiday promotion ' },
      admin,
    );
    await s.update(fee.id, { enabled: true, note: '   ' }, admin);
    const updates = await prisma.auditLog.findMany({
      where: { entityId: fee.id, action: 'platform_fee.updated' },
      orderBy: { createdAt: 'asc' },
      select: { details: true },
    });
    expect(updates.map((u) => u.details)).toEqual([
      {
        type: 'fixed',
        value: '20.00',
        enabled: false,
        note: 'Paused for the holiday promotion',
      },
      { type: 'fixed', value: '20.00', enabled: true },
    ]);
  });

  it('a fee switched off because another was enabled gets its own entry naming the new one', async () => {
    const admin = { userId: ids.admin, role: 'SUPER_ADMIN' };
    const first = await s.create(
      { type: CommissionType.PERCENTAGE, value: 5, enabled: true },
      admin,
    );
    const second = await s.create(
      { type: CommissionType.FIXED, value: 15, enabled: true },
      admin,
    );
    // Enabling the first again switches the second off, through update this time.
    await s.update(first.id, { enabled: true }, admin);
    const entries = (id: string) =>
      prisma.auditLog.findMany({
        where: { entityId: id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { action: true, actorId: true, companyId: true, details: true },
      });
    expect(await entries(first.id)).toEqual([
      expect.objectContaining({ action: 'platform_fee.created' }),
      {
        action: 'platform_fee.updated',
        actorId: ids.admin,
        companyId: null,
        details: {
          type: 'percentage',
          value: '5.00',
          enabled: false,
          replacedBy: second.id,
        },
      },
      expect.objectContaining({ action: 'platform_fee.updated' }),
    ]);
    expect((await entries(second.id)).map((e) => e.details)).toEqual([
      { type: 'fixed', value: '15.00', enabled: true },
      { type: 'fixed', value: '15.00', enabled: false, replacedBy: first.id },
    ]);
  });
});
