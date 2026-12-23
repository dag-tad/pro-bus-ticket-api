/**
 * Characterization tests for the driver and transport-company services
 * (PRISMA_MIGRATION_PLAN.md step 4c). The snapshots were recorded with the TypeORM
 * implementation; the Prisma implementation must produce the same output.
 * The driver list and detail are checked through DriverController, which shapes
 * their responses.
 *
 *   npm run test:db:up
 *   TEST_DB_URL=postgres://bticket_test:bticket_test@127.0.0.1:55442/bticket_test npm run test:integration
 *   npm run test:db:down
 *
 * Normalization is the one used by catalog-modules.int-spec.ts: JSON round trip,
 * seeded ids become labels, other uuids `<uuid>`, dates not seeded here `<date>`,
 * keys with null values dropped, user secrets dropped.
 */
// Time zone: test/support/global-setup.ts sets TZ=UTC (production runs in UTC).
import type { AuthUser } from 'src/decorators/current-user.decorator';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigService } from '@nestjs/config';
import { DriverService } from 'src/driver/driver.service';
import { DriverController } from 'src/driver/driver.controller';
import { TransportCompanyService } from 'src/transport-company/transport-company.service';
import { ImageUploader } from 'src/transport-company/cloudinary.config';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CreateDriverDTO } from 'src/dto/create-driver.dto';
import { CreateTransportCompanyDTO } from 'src/dto/create-transport-company.dto';
import { DriverStatus } from 'src/enums/driver-status.enum';
import { CompanyStatus } from 'src/enums/transport-company.enum';
import { Prisma } from 'src/generated/prisma/client';
import { prismaErrorToHttp } from 'src/common/prisma-exception.filter';
import { PrismaService } from 'src/prisma/prisma.service';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ACCESS_KEY } from 'src/decorators/access.decorator';
import { TransportCompanyController } from 'src/transport-company/transport-company.controller';
import { UpdateTransportCompanyStatusDTO } from 'src/dto/update-transport-company-status.dto';
import { UpdateCompanyCommissionDTO } from 'src/dto/update-company-commission.dto';
import { CommissionType } from 'src/enums/commission-type.enum';
import {
  resetSchemaFromMigrations,
  testDatabaseUrl,
  withoutTls,
} from './support/test-db';

// sendSMS never throws and resolves to whether the provider accepted it.
const mockedSendSMS = jest.fn((...args: unknown[]) => {
  void args;
  return Promise.resolve(true);
});
jest.mock('src/util/send-message', () => ({
  sendSMS: (...args: unknown[]) => mockedSendSMS(...args),
}));

const uploadImage = jest.fn((filePath: string) => {
  void filePath;
  return Promise.resolve({ url: 'https://cdn.test/logo.png', publicId: 'x' });
});
const imageUploader = { uploadImage } as unknown as ImageUploader;

// ---------------------------------------------------------------- services under test

interface Services {
  drivers: DriverService;
  driverController: DriverController;
  companies: TransportCompanyService;
}

// The snapshots were recorded with the TypeORM services (same scenarios, same
// normalization); since step 4c the services run on Prisma.
function buildServices(client: PrismaService): Services {
  const drivers = new DriverService(client);
  return {
    drivers,
    driverController: new DriverController(drivers),
    companies: new TransportCompanyService(imageUploader, client),
  };
}

// ---------------------------------------------------------------- seed + normalization

const ids = {
  admin: randomUUID(),
  companyAdmin: randomUUID(),
  userDriver1: randomUUID(),
  userNew: randomUUID(),
  userDisabled: randomUUID(),
  userOther: randomUUID(),
  userDriver3: randomUUID(),
  userPending: randomUUID(),
  company1: randomUUID(),
  company2: randomUUID(),
  model1: randomUUID(),
  bus1: randomUUID(),
  bus2: randomUUID(),
  driver1: randomUUID(),
  driver2: randomUUID(),
  driver3: randomUUID(),
  assignOld: randomUUID(),
  assignActive: randomUUID(),
};
const labelById = new Map<string, string>(
  Object.entries(ids).map(([k, v]) => [v, `<${k}>`]),
);

const day = (n: number) => new Date(Date.UTC(2026, 0, n, 8, 30, 0));
const seededDates = new Set(
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 21].map((n) => day(n).toISOString()),
);

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const SECRET_KEYS = new Set(['password', 'passwordHistory', 'fanNumber']);

function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || SECRET_KEYS.has(k)) continue;
      out[k] = normalizeValue(v);
    }
    return out;
  }
  if (typeof value === 'string') {
    if (labelById.has(value)) return labelById.get(value);
    if (UUID_RE.test(value)) return '<uuid>';
    if (ISO_RE.test(value)) return seededDates.has(value) ? value : '<date>';
  }
  return value;
}

/** JSON round trip (what the HTTP layer sends), then normalize. */
function norm(value: unknown): unknown {
  return normalizeValue(JSON.parse(JSON.stringify(value ?? null)));
}

type Row = { [key: string]: unknown };
interface PageResult {
  data: Row[];
  meta: { totalItems: number } & Row;
}
const normPage = (value: unknown) => norm(value) as PageResult;

function sortBy<T>(list: T[], key: (t: T) => string | number): T[] {
  return [...list].sort((a, b) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0,
  );
}

/** Company users have no defined order: sort them by email. */
function sortUsers(company: Row): Row {
  if (!Array.isArray(company.users)) return company;
  return {
    ...company,
    users: sortBy(company.users as Row[], (u) => String(u.email)),
  };
}

async function errorOf(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
    return 'no error';
  } catch (e) {
    const err = e as {
      constructor: { name: string };
      message: string;
      getStatus?: () => number;
    };
    return {
      error: err.constructor.name,
      status: err.getStatus?.(),
      message: err.message.replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        (id) => labelById.get(id) ?? '<uuid>',
      ),
    };
  }
}

function page(over: Partial<PaginationDto> = {}): PaginationDto {
  return Object.assign(new PaginationDto(), over);
}

/** The JWT payload the controllers receive as `user`. */
const jwtUser = (companyId?: string) =>
  ({ userId: ids.companyAdmin, companyId }) as unknown as AuthUser;

async function seedUser(
  prisma: PrismaService,
  id: string,
  first: string,
  email: string,
  phone: string,
  companyId: string | null,
  enabled: boolean,
  n: number,
  role = 'SALES',
  realm = 'TRANSPORT_COMPANY',
) {
  await prisma.$executeRaw`
    INSERT INTO users (id, "firstName", "lastName", email, phone, password, "passwordHistory",
                       "fanNumber", realm, role, enabled, gender, "profilePictureUrl", "companyId",
                       "createdAt", "updatedAt")
    VALUES (${id}::uuid, ${first}, 'Tester', ${email}, ${phone}, 'hash', ARRAY['old-hash'],
            'FAN', ${realm}::users_realm_enum, ${role}::users_role_enum, ${enabled}, 'MALE',
            'https://img/p.png', ${companyId}::uuid, ${day(n)}, ${day(n)})`;
}

async function seed(prisma: PrismaService): Promise<void> {
  for (const [id, name, trade, lic, status, n] of [
    [ids.company1, 'Selam Bus', 'Selam', 'LIC-1', 'ACTIVE', 1],
    [ids.company2, 'Sky Bus', 'Skyline', 'LIC-2', 'PENDING', 2],
  ] as const) {
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "tradeName", "phoneNumber", region,
                                       city, status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${id}::uuid, ${lic}, ${name}, ${trade}, '0911111111', 'Addis Ababa', 'Addis Ababa',
              ${status}::transport_companies_status_enum, 7.5, ${day(n)}, ${day(n)})`;
  }
  await seedUser(
    prisma,
    ids.admin,
    'Ada',
    'ada@example.com',
    '0911000000',
    null,
    true,
    1,
    'SUPER_ADMIN',
    'SYSTEM',
  );
  await seedUser(
    prisma,
    ids.companyAdmin,
    'Cora',
    'cora@selam.test',
    '0911000001',
    ids.company1,
    true,
    1,
    'COMPANY_ADMIN',
  );
  await seedUser(
    prisma,
    ids.userDriver1,
    'Dawit',
    'dawit@selam.test',
    '0911000002',
    ids.company1,
    true,
    2,
  );
  await seedUser(
    prisma,
    ids.userNew,
    'Eden',
    'eden@selam.test',
    '0911000003',
    ids.company1,
    true,
    3,
  );
  await seedUser(
    prisma,
    ids.userDisabled,
    'Fikir',
    'fikir@selam.test',
    '0911000004',
    ids.company1,
    false,
    4,
  );
  await seedUser(
    prisma,
    ids.userOther,
    'Gash',
    'gash@sky.test',
    '0911000005',
    ids.company2,
    true,
    5,
  );
  await seedUser(
    prisma,
    ids.userDriver3,
    'Hana',
    'hana@selam.test',
    '0911000006',
    ids.company1,
    true,
    6,
  );
  await seedUser(
    prisma,
    ids.userPending,
    'Iman',
    'iman@sky.test',
    '0911000007',
    ids.company2,
    true,
    7,
  );

  await prisma.$executeRaw`
    INSERT INTO bus_models (id, model, manufacturer, "yearOfManufacture", "totalSeats",
                            "createdById", "createdAt", "updatedAt")
    VALUES (${ids.model1}::uuid, 'Coaster', 'Toyota', 2019, 30, ${ids.admin}::uuid, ${day(1)}, ${day(1)})`;
  await prisma.$executeRaw`
    INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", "createdById",
                       "createdAt", "updatedAt") VALUES
      (${ids.bus1}::uuid, ${ids.company1}::uuid, ${ids.model1}::uuid, 'AA-1', '101', ${ids.admin}::uuid, ${day(1)}, ${day(1)}),
      (${ids.bus2}::uuid, ${ids.company1}::uuid, ${ids.model1}::uuid, 'AA-2', '102', ${ids.admin}::uuid, ${day(2)}, ${day(2)})`;
  await prisma.$executeRaw`
    INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass", status,
                         "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn",
                         "createdAt", "updatedAt") VALUES
      (${ids.driver1}::uuid, ${ids.company1}::uuid, ${ids.userDriver1}::uuid, 'L-1', 'C', 'ACTIVE',
       ${ids.companyAdmin}::uuid, ${day(20)}, ${day(21)}, ${day(3)}, ${day(3)}),
      (${ids.driver2}::uuid, ${ids.company2}::uuid, ${ids.userOther}::uuid, 'L-2', 'D', 'ON_LIVE',
       ${ids.admin}::uuid, ${day(20)}, ${day(21)}, ${day(4)}, ${day(4)}),
      (${ids.driver3}::uuid, ${ids.company1}::uuid, ${ids.userDriver3}::uuid, 'L-3', 'B', 'SUSPENDED',
       ${ids.companyAdmin}::uuid, ${day(20)}, ${day(21)}, ${day(5)}, ${day(6)})`;
  await prisma.$executeRaw`
    INSERT INTO driver_bus (id, "driverId", "busId", "isActive", "assignedAt", "unassignedAt",
                            "createdAt", "updatedAt") VALUES
      (${ids.assignOld}::uuid, ${ids.driver1}::uuid, ${ids.bus1}::uuid, false, ${day(3)}, ${day(4)}, ${day(3)}, ${day(4)}),
      (${ids.assignActive}::uuid, ${ids.driver1}::uuid, ${ids.bus2}::uuid, true, ${day(4)}, NULL, ${day(4)}, ${day(4)})`;
}

// ---------------------------------------------------------------- setup

let prisma: PrismaService;
let s: Services;

beforeAll(async () => {
  if (new Date(2026, 0, 1).getTimezoneOffset() !== 0) {
    throw new Error(
      'Tests must run with TZ=UTC (see test/support/global-setup.ts)',
    );
  }
  const url = testDatabaseUrl();
  await resetSchemaFromMigrations(url);
  prisma = new PrismaService({
    get: () => withoutTls(url),
  } as unknown as ConfigService);
  await prisma.$connect();
  await seed(prisma);
  s = buildServices(prisma);
}, 120000);

afterAll(async () => {
  await prisma?.$disconnect();
});

beforeEach(() => {
  mockedSendSMS.mockClear();
  uploadImage.mockClear();
});

const assignments = async () =>
  norm(
    await prisma.driverBus.findMany({
      orderBy: [{ assignedAt: 'asc' }, { driverId: 'asc' }],
      select: {
        driverId: true,
        busId: true,
        isActive: true,
        unassignedAt: true,
      },
    }),
  );

// ---------------------------------------------------------------- drivers: reads

describe('Driver reads', () => {
  it('paginate: company drivers with the active bus (controller shape)', async () => {
    expect(
      norm(await s.driverController.paginate(jwtUser(ids.company1), page())),
    ).toMatchSnapshot();
  });

  it('paginate: firstName ASC, page 2', async () => {
    expect(
      norm(
        await s.driverController.paginate(
          jwtUser(ids.company1),
          page({ page: 2, limit: 1, sortBy: 'firstName', sortOrder: 'ASC' }),
        ),
      ),
    ).toMatchSnapshot();
  });

  it('paginate: search by bus plate, license number and name', async () => {
    for (const search of ['aa-1', 'l-3', 'DAWIT', 'nobody']) {
      const result = normPage(
        await s.driverController.paginate(
          jwtUser(ids.company1),
          page({ search }),
        ),
      );
      expect({
        search,
        ids: result.data.map((d) => d.id),
        total: result.meta.totalItems,
      }).toMatchSnapshot();
    }
  });

  it('paginate: unknown sortBy falls back to createdAt', async () => {
    const result = normPage(
      await s.driverController.paginate(
        jwtUser(ids.company1),
        page({ sortBy: 'nope', sortOrder: 'ASC' }),
      ),
    );
    expect(result.data.map((d) => d.id)).toMatchSnapshot();
  });

  it('paginate: licenseNumber DESC, other company', async () => {
    const result = normPage(
      await s.driverController.paginate(
        jwtUser(ids.company2),
        page({ sortBy: 'licenseNumber', sortOrder: 'DESC' }),
      ),
    );
    expect(result).toMatchSnapshot();
  });

  it('paginate: a user without a company', async () => {
    expect(
      await errorOf(async () =>
        expect(
          norm(await s.driverController.paginate(jwtUser(undefined), page())),
        ).toMatchSnapshot(),
      ),
    ).toMatchSnapshot();
  });

  it('getDriverById: detail (controller shape); not found', async () => {
    expect(
      norm(
        await s.driverController.getDriverById(
          ids.driver1,
          jwtUser(ids.company1),
        ),
      ),
    ).toMatchSnapshot();
    expect(
      norm(
        await s.driverController.getDriverById(
          ids.driver3,
          jwtUser(ids.company1),
        ),
      ),
    ).toMatchSnapshot();
    expect(
      await errorOf(() =>
        s.driverController.getDriverById(randomUUID(), jwtUser(ids.company1)),
      ),
    ).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- drivers: writes

const newDriver = (over: Partial<CreateDriverDTO> = {}): CreateDriverDTO => ({
  userId: ids.userNew,
  licenseNumber: 'L-9',
  licenseClass: 'A',
  drivingLicenseIssuedOn: day(20),
  drivingLicenseExpiredOn: day(21),
  ...over,
});

describe('Driver writes', () => {
  it('createDriver: creates the driver and makes the user a company DRIVER', async () => {
    const created = await s.drivers.createDriver(
      ids.companyAdmin,
      ids.company1,
      newDriver(),
    );
    expect(norm(created)).toMatchSnapshot();
    expect(
      await prisma.user.findUnique({
        where: { id: ids.userNew },
        select: { role: true, realm: true },
      }),
    ).toMatchSnapshot();
  });

  it('createDriver: rejections are thrown with their status (F24)', async () => {
    const cases: [string, string, CreateDriverDTO][] = [
      [ids.companyAdmin, ids.company1, newDriver({ userId: ids.userDriver1 })],
      [randomUUID(), ids.company1, newDriver({ userId: ids.userDisabled })],
      [ids.companyAdmin, ids.company1, newDriver({ userId: ids.userDisabled })],
      [ids.companyAdmin, ids.company1, newDriver({ userId: ids.userOther })],
      [ids.admin, ids.company2, newDriver({ userId: ids.userPending })],
      [
        ids.companyAdmin,
        ids.company1,
        newDriver({ userId: ids.userDisabled, licenseNumber: 'L-1' }),
      ],
    ];
    for (const [createdBy, companyId, dto] of cases) {
      expect(
        await errorOf(() => s.drivers.createDriver(createdBy, companyId, dto)),
      ).toMatchSnapshot();
    }
  });

  it('createDriver: a database error is thrown as it is and rolls back (F24)', async () => {
    await prisma.user.update({
      where: { id: ids.userDisabled },
      data: { enabled: true },
    });
    let thrown: unknown;
    try {
      await s.drivers.createDriver(
        ids.companyAdmin,
        ids.company1,
        newDriver({ userId: ids.userDisabled, licenseNumber: 'L-1' }),
      );
    } catch (e) {
      thrown = e;
    }
    // the duplicate licence number; the global filter makes it a 409
    expect(thrown).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    const known = thrown as Prisma.PrismaClientKnownRequestError;
    expect(known.code).toBe('P2002');
    expect(prismaErrorToHttp(known)?.getStatus()).toBe(409);
    expect(
      await prisma.user.findUnique({
        where: { id: ids.userDisabled },
        select: { role: true, realm: true },
      }),
    ).toMatchSnapshot();
  });

  it('assignDriverToBus: ends the driver and bus assignments, creates a new one', async () => {
    const assignment = await s.driverController.assignBus(
      jwtUser(ids.company1),
      ids.driver3,
      { busId: ids.bus2 },
    );
    expect(norm(assignment)).toMatchSnapshot();
    expect(await assignments()).toMatchSnapshot();
  });

  it('assignDriverToBus: an unknown bus fails and changes nothing', async () => {
    const before = await assignments();
    const err = (await errorOf(() =>
      s.drivers.assignDriverToBus({
        driverId: ids.driver3,
        busId: randomUUID(),
      }),
    )) as Row;
    // Since F16c a 404 before anything is written (was a database error).
    expect(err).toMatchObject({ status: 404, message: 'Bus not found.' });
    expect(await assignments()).toEqual(before);
  });

  it('updateStatus: company scope; returns the driver', async () => {
    expect(
      norm(
        await s.driverController.updateStatus(
          jwtUser(ids.company1),
          ids.driver1,
          { status: DriverStatus.INACTIVE },
        ),
      ),
    ).toMatchSnapshot();
    // another company's driver: 404 (F24; was a returned 400)
    expect(
      await errorOf(() =>
        s.driverController.updateStatus(jwtUser(ids.company1), ids.driver2, {
          status: DriverStatus.INACTIVE,
        }),
      ),
    ).toMatchObject({
      error: 'NotFoundException',
      status: 404,
      message: 'Driver not found.',
    });
    expect(
      norm(
        await s.drivers.updateStatus({
          companyId: undefined as unknown as string,
          driverId: ids.driver2,
          status: DriverStatus.SUSPENDED,
        }),
      ),
    ).toMatchSnapshot();
  });
});

// ---------------------------------------------------------------- companies

const newCompany = (
  over: Partial<CreateTransportCompanyDTO> = {},
): CreateTransportCompanyDTO => ({
  licenseNumber: 'LIC-3',
  name: 'Abay Bus',
  tradeName: 'Abay',
  description: 'Lake routes',
  website: 'https://abay.test',
  email: 'info@abay.test',
  phoneNumber: '0922000000',
  alternativePhone: '0922000001',
  region: 'Amhara',
  city: 'Bahir Dar',
  subcity: 'Belay Zeleke',
  woreda: '05',
  firstName: 'Jemal',
  lastName: 'Ali',
  phone: '0922000002',
  adminEmail: 'jemal@abay.test',
  ...over,
});

const smsCalls = () =>
  mockedSendSMS.mock.calls.map(([phone, text]) => [
    phone,
    String(text).replace(/\d{6}/, '<otp>'),
  ]);

describe('TransportCompany reads', () => {
  it('findAll: defaults, with users', async () => {
    const result = normPage(await s.companies.findAll(page()));
    expect({ ...result, data: result.data.map(sortUsers) }).toMatchSnapshot();
  });

  it('findAll: search name or trade name; name ASC', async () => {
    for (const search of ['SKY', 'selam', 'none']) {
      const result = normPage(await s.companies.findAll(page({ search })));
      expect({
        search,
        names: result.data.map((c) => c.name),
        total: result.meta.totalItems,
      }).toMatchSnapshot();
    }
    const byName = normPage(
      await s.companies.findAll(
        page({ limit: 1, sortBy: 'name', sortOrder: 'ASC' }),
      ),
    );
    expect({
      names: byName.data.map((c) => c.name),
      meta: byName.meta,
    }).toMatchSnapshot();
  });

  it('getCompanyById: found and not found', async () => {
    expect(
      norm(await s.companies.getCompanyById(ids.company2)),
    ).toMatchSnapshot();
    expect(await s.companies.getCompanyById(randomUUID())).toBeNull();
  });
});

describe('TransportCompany writes', () => {
  it('create: company and its admin user; SMS with the password', async () => {
    const result = await s.companies.create(ids.admin, newCompany());
    expect(norm(result)).toMatchSnapshot();
    expect(smsCalls()).toMatchSnapshot();
    expect(uploadImage).not.toHaveBeenCalled();
  });

  it('create: with a logo file', async () => {
    const file = path.join(os.tmpdir(), `logo-${randomUUID()}.png`);
    fs.writeFileSync(file, 'png');
    const result = (await s.companies.create(
      ids.admin,
      newCompany({
        licenseNumber: 'LIC-4',
        name: 'Zemen Bus',
        phone: '0933000002',
        adminEmail: 'admin@zemen.test',
      }),
      { path: file } as Express.Multer.File,
    )) as unknown as { company: Row };
    expect(result.company.logoUrl).toBe('https://cdn.test/logo.png');
    expect(uploadImage).toHaveBeenCalledWith(file);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('create: duplicates are thrown as 409 and leave nothing behind (F24)', async () => {
    const count = () => prisma.transportCompany.count();
    const before = await count();
    const duplicate = {
      error: 'ConflictException',
      status: 409,
      message: 'A company with this name or licence number already exists.',
    };
    expect(
      await errorOf(() =>
        s.companies.create(ids.admin, newCompany({ licenseNumber: 'LIC-1' })),
      ),
    ).toEqual(duplicate);
    expect(
      await errorOf(() =>
        s.companies.create(ids.admin, newCompany({ name: 'Sky Bus' })),
      ),
    ).toEqual(duplicate);
    expect(
      await errorOf(() =>
        s.companies.create(
          ids.admin,
          newCompany({
            licenseNumber: 'LIC-5',
            name: 'Dup Admin Bus',
            adminEmail: 'ada@example.com',
          }),
        ),
      ),
    ).toEqual({
      error: 'ConflictException',
      status: 409,
      message: 'Key (phone)=(0922000002) already exists.',
    });
    expect(await count()).toBe(before);
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('updateTransportCompany: partial update; unknown id; with a logo', async () => {
    expect(
      await s.companies.updateTransportCompany(ids.company2, {
        tradeName: 'Sky Line',
        website: 'https://sky.test',
      }),
    ).toMatchSnapshot();
    expect(
      norm(await s.companies.getCompanyById(ids.company2)),
    ).toMatchSnapshot();
    expect(
      await s.companies.updateTransportCompany(randomUUID(), {
        tradeName: 'x',
      }),
    ).toMatchSnapshot();

    const file = path.join(os.tmpdir(), `logo-${randomUUID()}.png`);
    fs.writeFileSync(file, 'png');
    expect(
      await s.companies.updateTransportCompany(
        ids.company2,
        { description: 'New logo' },
        { path: file } as Express.Multer.File,
      ),
    ).toMatchSnapshot();
    expect(fs.existsSync(file)).toBe(false);
    const company = await prisma.transportCompany.findUnique({
      where: { id: ids.company2 },
      select: { logoUrl: true, description: true },
    });
    expect(company).toEqual({
      logoUrl: 'https://cdn.test/logo.png',
      description: 'New logo',
    });
  });

  it('updateStatus: known and unknown id', async () => {
    expect(
      await s.companies.updateStatus(
        ids.company2,
        CompanyStatus.ACTIVE,
        ids.admin,
      ),
    ).toMatchSnapshot();
    expect(
      await s.companies.updateStatus(
        randomUUID(),
        CompanyStatus.ACTIVE,
        ids.admin,
      ),
    ).toMatchSnapshot();
    expect(
      (
        await prisma.transportCompany.findUnique({
          where: { id: ids.company2 },
          select: { status: true },
        })
      )?.status,
    ).toBe('ACTIVE');
  });
});

// ---------------------------------------------------------------- intentional changes

describe('Changes made during the Prisma port (step 4c)', () => {
  it('createDriver without a company id is rejected (TypeORM used the first ACTIVE company)', async () => {
    const before = await prisma.driver.count();
    expect(
      await errorOf(() =>
        s.drivers.createDriver(
          ids.admin,
          undefined as unknown as string,
          newDriver({ userId: ids.userPending, licenseNumber: 'L-77' }),
        ),
      ),
    ).toMatchObject({
      error: 'NotFoundException',
      message: 'The selected company is not found or not active.',
    });
    expect(await prisma.driver.count()).toBe(before);
    expect(
      await prisma.user.findUnique({
        where: { id: ids.userPending },
        select: { role: true },
      }),
    ).toEqual({ role: 'SALES' });
  });

  it('searching by an old bus still shows the driver active bus', async () => {
    // driver1: active on bus1 now, bus2 is an ended assignment. TypeORM filtered
    // the joined assignments by the search, so assignedBus came back empty.
    await s.drivers.assignDriverToBus({
      driverId: ids.driver1,
      busId: ids.bus1,
    });
    const result = normPage(
      await s.driverController.paginate(
        jwtUser(ids.company1),
        page({ search: 'AA-2' }),
      ),
    );
    const driver1 = result.data.find((d) => d.id === '<driver1>');
    expect(driver1?.assignedBus).toMatchObject({ plateNumber: 'AA-1' });
  });

  it('driver and company responses do not include user secrets (F13 / D7)', async () => {
    const list = await s.companies.findAll(page());
    const created = await s.companies.create(
      ids.admin,
      newCompany({
        licenseNumber: 'LIC-8',
        name: 'Lalibela Bus',
        phone: '0944000002',
        adminEmail: 'admin@lalibela.test',
      }),
    );
    const users = [
      ...list.data.flatMap((c) => c.users),
      (created as { user: object }).user,
    ];
    expect(users.length).toBeGreaterThan(1);
    for (const user of users) {
      expect(user).not.toHaveProperty('password');
      expect(user).not.toHaveProperty('passwordHistory');
      expect(user).not.toHaveProperty('fanNumber');
    }

    await prisma.user.update({
      where: { id: ids.userPending },
      data: { companyId: ids.company1 },
    });
    const driver = (await s.drivers.createDriver(
      ids.companyAdmin,
      ids.company1,
      newDriver({ userId: ids.userPending, licenseNumber: 'L-88' }),
    )) as { createdBy: object };
    expect(driver.createdBy).toHaveProperty('id', ids.companyAdmin);
    expect(driver.createdBy).not.toHaveProperty('password');
  });

  it('a registered company admin belongs to the new company (TypeORM saved no companyId)', async () => {
    const result = (await s.companies.create(
      ids.admin,
      newCompany({
        licenseNumber: 'LIC-9',
        name: 'Gondar Bus',
        phone: '0955000002',
        adminEmail: 'admin@gondar.test',
      }),
    )) as { company: { id: string }; user: { id: string; companyId: string } };
    expect(result.user.companyId).toBe(result.company.id);
    expect(
      await prisma.user.findUnique({
        where: { id: result.user.id },
        select: { companyId: true, role: true },
      }),
    ).toEqual({ companyId: result.company.id, role: 'COMPANY_ADMIN' });
  });

  it('unknown sortBy on the company list is 400 (was a 500 and part of the SQL)', async () => {
    expect(
      await errorOf(() =>
        s.companies.findAll(page({ sortBy: 'name; DROP TABLE users' })),
      ),
    ).toMatchObject({ error: 'BadRequestException', status: 400 });
  });

  it('company update writes only company columns (a `logo` text field was a 500)', async () => {
    const result = await s.companies.updateTransportCompany(ids.company1, {
      tradeName: 'Selam Express',
      logo: 'not-a-file',
      status: 'SUSPENDED',
    } as never);
    expect(result).toEqual({
      success: true,
      message: "'Company updated successfully",
    });
    expect(
      await prisma.transportCompany.findUnique({
        where: { id: ids.company1 },
        select: { tradeName: true, status: true },
      }),
    ).toEqual({ tradeName: 'Selam Express', status: 'ACTIVE' });
  });
});

// ---------------------------------------------------------------- F14

describe('F14: only a super admin creates companies and changes their status', () => {
  const companyRow = (id: string) =>
    prisma.transportCompany.findUniqueOrThrow({
      where: { id },
      select: {
        status: true,
        approvedById: true,
        approvedAt: true,
        rejectionReason: true,
        updatedById: true,
      },
    });

  it('the routes require the SYSTEM realm and the SUPER_ADMIN role', () => {
    const reflector = new Reflector();
    for (const name of ['updateStatus', 'create']) {
      const handler = Object.getOwnPropertyDescriptor(
        TransportCompanyController.prototype,
        name,
      )?.value as (...args: never[]) => unknown;
      expect(reflector.get(ACCESS_KEY, handler)).toEqual({
        realms: ['SYSTEM'],
        roles: ['SUPER_ADMIN'],
        mode: 'AND',
      });
    }
  });

  it('rejecting stores the reason; approving records who and when and clears it', async () => {
    expect(
      await s.companies.updateStatus(
        ids.company2,
        CompanyStatus.REJECTED,
        ids.admin,
        '  Licence could not be verified.  ',
      ),
    ).toMatchObject({ success: true });
    expect(await companyRow(ids.company2)).toMatchObject({
      status: 'REJECTED',
      rejectionReason: 'Licence could not be verified.',
      updatedById: ids.admin,
    });

    const before = Date.now();
    await s.companies.updateStatus(
      ids.company2,
      CompanyStatus.ACTIVE,
      ids.admin,
    );
    const approved = await companyRow(ids.company2);
    expect(approved).toMatchObject({
      status: 'ACTIVE',
      approvedById: ids.admin,
      rejectionReason: null,
    });
    expect(approved.approvedAt!.getTime()).toBeGreaterThanOrEqual(
      before - 1000,
    );

    // Suspending keeps the approval record.
    await s.companies.updateStatus(
      ids.company2,
      CompanyStatus.SUSPENDED,
      ids.admin,
    );
    expect(await companyRow(ids.company2)).toMatchObject({
      status: 'SUSPENDED',
      approvedById: ids.admin,
      approvedAt: approved.approvedAt,
    });

    // Rejecting without a reason is allowed.
    await s.companies.updateStatus(
      ids.company2,
      CompanyStatus.REJECTED,
      ids.admin,
    );
    expect(await companyRow(ids.company2)).toMatchObject({
      status: 'REJECTED',
      rejectionReason: null,
    });
  });

  it('a rejection reason with another status is 400 and changes nothing', async () => {
    const before = await companyRow(ids.company2);
    expect(
      await errorOf(() =>
        s.companies.updateStatus(
          ids.company2,
          CompanyStatus.ACTIVE,
          ids.admin,
          'not a rejection',
        ),
      ),
    ).toMatchObject({
      error: 'BadRequestException',
      status: 400,
      message: 'A rejection reason is only accepted with the REJECTED status.',
    });
    expect(await companyRow(ids.company2)).toEqual(before);
  });

  it('the status must be a known company status', async () => {
    const errorsOf = async (body: object) =>
      (await validate(plainToInstance(UpdateTransportCompanyStatusDTO, body)))
        .map((e) => e.property)
        .sort();
    expect(await errorsOf({ status: 'APPROVED' })).toEqual(['status']);
    expect(await errorsOf({ status: 'REJECTED', rejectionReason: '' })).toEqual(
      ['rejectionReason'],
    );
    expect(
      await errorsOf({ status: 'REJECTED', rejectionReason: 'Fake licence' }),
    ).toEqual([]);
  });

  it('create records the super admin on the company and its first admin', async () => {
    const result = (await s.companies.create(
      ids.admin,
      newCompany({
        licenseNumber: 'LIC-14',
        name: 'Axum Bus',
        phone: '0966000014',
        adminEmail: 'admin@axum.test',
      }),
    )) as { company: { id: string }; user: { id: string } };
    expect(
      await prisma.transportCompany.findUniqueOrThrow({
        where: { id: result.company.id },
        select: { createdById: true, status: true },
      }),
    ).toEqual({ createdById: ids.admin, status: 'PENDING' });
    expect(
      await prisma.user.findUniqueOrThrow({
        where: { id: result.user.id },
        select: { createdById: true },
      }),
    ).toEqual({ createdById: ids.admin });
  });
});

// ---------------------------------------------------------------- F16c

describe('F16c: a company admin reaches only their own company drivers', () => {
  // driver1, driver3, bus1, bus2 belong to company1; driver2 to company2.
  it('detail: another company driver is not found; a super admin sees it', async () => {
    expect(
      await errorOf(() =>
        s.driverController.getDriverById(ids.driver2, jwtUser(ids.company1)),
      ),
    ).toMatchObject({ status: 404 });
    expect(await s.drivers.getDriverById(ids.driver2, ids.company1)).toBeNull();
    expect((await s.drivers.getDriverById(ids.driver2, null))?.id).toBe(
      ids.driver2,
    );
  });

  it('assign: another company driver or bus is not found; mixed companies are refused', async () => {
    const before = await assignments();
    expect(
      await errorOf(() =>
        s.driverController.assignBus(jwtUser(ids.company2), ids.driver2, {
          busId: ids.bus1,
        }),
      ),
    ).toMatchObject({ status: 404, message: 'Bus not found.' });
    expect(
      await errorOf(() =>
        s.driverController.assignBus(jwtUser(ids.company1), ids.driver2, {
          busId: ids.bus1,
        }),
      ),
    ).toMatchObject({ status: 404, message: 'Driver not found.' });
    // A super admin (no scope) still cannot mix companies.
    expect(
      await errorOf(() =>
        s.drivers.assignDriverToBus({
          driverId: ids.driver2,
          busId: ids.bus1,
          companyId: null,
        }),
      ),
    ).toMatchObject({
      status: 400,
      message: 'The driver and the bus belong to different companies.',
    });
    expect(await assignments()).toEqual(before);
  });

  it('a company user without a company gets 403', async () => {
    expect(
      await errorOf(() =>
        s.driverController.getDriverById(ids.driver1, jwtUser(undefined)),
      ),
    ).toMatchObject({ status: 403 });
  });
});

// ---------------------------------------------------------------- F16e

describe('F16e: a company admin lists only their own company', () => {
  it('company scope: own company only (also when searching); a super admin sees all', async () => {
    const own = normPage(await s.companies.findAll(page(), ids.company1));
    expect(own.data.map((c) => c.id)).toEqual(['<company1>']);
    expect(own.meta.totalItems).toBe(1);
    const searched = normPage(
      await s.companies.findAll(page({ search: 'sky' }), ids.company1),
    );
    expect(searched.data).toEqual([]);
    const all = normPage(await s.companies.findAll(page(), null));
    expect(all.meta.totalItems).toBeGreaterThan(1);
  });
});

describe('F43: the super admin sets a company commission (AD02)', () => {
  const commissionOf = async (id: string) => {
    const c = await prisma.transportCompany.findUniqueOrThrow({
      where: { id },
      select: {
        commissionType: true,
        commissionValue: true,
        updatedById: true,
      },
    });
    return {
      type: c.commissionType,
      value: c.commissionValue.toFixed(2),
      updatedById: c.updatedById,
    };
  };
  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };

  it('the route requires the SYSTEM realm and the SUPER_ADMIN role', () => {
    const handler = Object.getOwnPropertyDescriptor(
      TransportCompanyController.prototype,
      'updateCommission',
    )?.value as (...args: never[]) => unknown;
    expect(new Reflector().get(ACCESS_KEY, handler)).toEqual({
      realms: ['SYSTEM'],
      roles: ['SUPER_ADMIN'],
      mode: 'AND',
    });
  });

  it('a percentage up to 100 or a fixed amount per seat; any value, no 5–10 % band', async () => {
    expect(
      await s.companies.updateCommission(
        ids.company2,
        { type: CommissionType.PERCENTAGE, value: 12.5 },
        ids.admin,
      ),
    ).toEqual({
      id: ids.company2,
      commissionType: 'percentage',
      commissionValue: '12.50',
    });
    expect(await commissionOf(ids.company2)).toEqual({
      type: 'percentage',
      value: '12.50',
      updatedById: ids.admin,
    });
    await s.companies.updateCommission(
      ids.company2,
      { type: CommissionType.FIXED, value: 150 },
      ids.admin,
    );
    expect(await commissionOf(ids.company2)).toMatchObject({
      type: 'fixed',
      value: '150.00',
    });
    expect(
      await failure(() =>
        s.companies.updateCommission(
          ids.company2,
          { type: CommissionType.PERCENTAGE, value: 100.01 },
          ids.admin,
        ),
      ),
    ).toEqual({
      status: 400,
      message: 'A percentage commission cannot be more than 100.',
    });
    expect(
      await failure(() =>
        s.companies.updateCommission(
          randomUUID(),
          { type: CommissionType.PERCENTAGE, value: 5 },
          ids.admin,
        ),
      ),
    ).toEqual({ status: 404, message: 'Transport company not found.' });
    expect(await commissionOf(ids.company2)).toMatchObject({
      type: 'fixed',
      value: '150.00',
    });
  });

  it('validation; the database refuses a negative value or a percentage over 100', async () => {
    const problems = async (dto: object) =>
      (await validate(plainToInstance(UpdateCompanyCommissionDTO, dto))).map(
        (e) => e.property,
      );
    expect(await problems({ type: 'percentage', value: 7.5 })).toEqual([]);
    expect(await problems({ type: 'share', value: -1 })).toEqual([
      'type',
      'value',
    ]);
    expect(await problems({ type: 'fixed', value: 1.234 })).toEqual(['value']);
    for (const data of [
      { commissionType: 'fixed' as const, commissionValue: -1 },
      { commissionType: 'percentage' as const, commissionValue: 101 },
    ]) {
      expect(
        JSON.stringify(
          await errorOf(() =>
            prisma.transportCompany.update({
              where: { id: ids.company2 },
              data,
            }),
          ),
        ),
      ).toContain('CHK_transport_companies_commission');
    }
  });
});

describe('F51: the company changes in this file are in the audit log', () => {
  it('records each action under the changed row and its company', async () => {
    const rows = await prisma.$queryRaw<
      { action: string; entries: number; matched: number; wrong: number }[]
    >`
      SELECT a.action, count(*)::int AS entries, count(e.id)::int AS matched,
             count(*) FILTER (WHERE e.id IS NOT NULL
                                AND a."companyId" IS DISTINCT FROM e.id)::int AS wrong
      FROM audit_logs a
      LEFT JOIN transport_companies e ON e.id = a."entityId"
      GROUP BY a.action ORDER BY a.action`;
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'company.commission_changed',
        'company.created',
        'company.status_changed',
        'company.updated',
      ]),
    );
    for (const row of rows) {
      expect({ action: row.action, wrong: row.wrong }).toEqual({
        action: row.action,
        wrong: 0,
      });
      expect(row.matched).toBeGreaterThan(0);
    }
  });
});
