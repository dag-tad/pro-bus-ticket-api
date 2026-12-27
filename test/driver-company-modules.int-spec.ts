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
import { DriverAssignmentService } from 'src/driver/driver-assignment.service';
import { DriverController } from 'src/driver/driver.controller';
import { TransportCompanyService } from 'src/transport-company/transport-company.service';
import { ImageUploader } from 'src/transport-company/cloudinary.config';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CompanyListQueryDto } from 'src/dto/company-list-query.dto';
import { CreateDriverDTO } from 'src/dto/create-driver.dto';
import { CreateTransportCompanyDTO } from 'src/dto/create-transport-company.dto';
import { DriverStatus } from 'src/enums/driver-status.enum';
import { CompanyStatus } from 'src/enums/transport-company.enum';
import { Prisma } from 'src/generated/prisma/client';
import { prismaErrorToHttp } from 'src/common/prisma-exception.filter';
import { PrismaService } from 'src/prisma/prisma.service';
import { toTransportCompanyResponse } from 'src/prisma/selects';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ACCESS_KEY } from 'src/decorators/access.decorator';
import { TransportCompanyController } from 'src/transport-company/transport-company.controller';
import { UpdateTransportCompanyStatusDTO } from 'src/dto/update-transport-company-status.dto';
import { UpdateCompanyCommissionDTO } from 'src/dto/update-company-commission.dto';
import { CommissionType } from 'src/enums/commission-type.enum';
import { deliverDue } from 'src/notification/outbox';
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

// No real email is ever sent: sendEmail resolves to whether it was accepted.
const mockedSendEmail = jest.fn((...args: unknown[]) => {
  void args;
  return Promise.resolve(true);
});
const mockedEmailConfigured = jest.fn(() => true);
jest.mock('src/util/send-email', () => ({
  sendEmail: (...args: unknown[]) => mockedSendEmail(...args),
  emailConfigured: () => mockedEmailConfigured(),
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
    driverController: new DriverController(
      drivers,
      new DriverAssignmentService(client),
    ),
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
  mockedSendEmail.mockClear();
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
    for (const name of ['updateStatus', 'statusHistory', 'create']) {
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
        { reason: '  Licence could not be verified.  ' },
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

    // Suspending keeps the approval record; its reason is not a rejection reason.
    await s.companies.updateStatus(
      ids.company2,
      CompanyStatus.SUSPENDED,
      ids.admin,
      { reason: 'Unpaid fees.' },
    );
    expect(await companyRow(ids.company2)).toMatchObject({
      status: 'SUSPENDED',
      approvedById: ids.admin,
      approvedAt: approved.approvedAt,
      rejectionReason: null,
    });
  });

  it('SUSPENDED and REJECTED need a reason (decisions 2026-12-25): 400, nothing changed', async () => {
    const before = await companyRow(ids.company2);
    for (const status of [CompanyStatus.SUSPENDED, CompanyStatus.REJECTED]) {
      for (const reason of [undefined, '', '   ']) {
        expect(
          await errorOf(() =>
            s.companies.updateStatus(ids.company2, status, ids.admin, {
              reason,
            }),
          ),
        ).toEqual({
          error: 'BadRequestException',
          status: 400,
          message: `A reason is required to set the status to ${status}.`,
        });
      }
    }
    expect(await companyRow(ids.company2)).toEqual(before);
  });

  it('a reason is accepted with the other statuses too; only REJECTED stores it on the company', async () => {
    for (const status of [
      CompanyStatus.INACTIVE,
      CompanyStatus.PENDING,
      CompanyStatus.ACTIVE,
    ]) {
      expect(
        await s.companies.updateStatus(ids.company2, status, ids.admin, {
          reason: `Note for ${status}`,
        }),
      ).toMatchObject({ success: true });
      expect(await companyRow(ids.company2)).toMatchObject({
        status,
        rejectionReason: null,
      });
    }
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
    expect(
      await errorsOf({
        status: 'SUSPENDED',
        reason: '  ',
        notifyAdmin: 'yes',
      }),
    ).toEqual(['notifyAdmin', 'reason']);
    expect(
      await errorsOf({ status: 'SUSPENDED', reason: 'x'.repeat(501) }),
    ).toEqual(['reason']);
    const dto = plainToInstance(UpdateTransportCompanyStatusDTO, {
      status: 'SUSPENDED',
      reason: '  Unpaid fees.  ',
      notifyAdmin: true,
    });
    expect(await validate(dto)).toEqual([]);
    expect(dto.reason).toBe('Unpaid fees.');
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

describe('Dashboard onboarding: the company list filters by status', () => {
  it('status filter: only that status, combined with scope and search; the DTO checks the value', async () => {
    const rows = await prisma.transportCompany.findMany({
      select: { id: true, status: true },
    });
    for (const status of Object.values(CompanyStatus)) {
      const listed = await s.companies.findAll({
        ...page({ limit: 100 }),
        status,
      });
      const expected = rows.filter((r) => r.status === (status as string));
      expect(listed.meta.totalItems).toBe(expected.length);
      expect(listed.data.map((c) => c.id).sort()).toEqual(
        expected.map((r) => r.id).sort(),
      );
    }

    const own = rows.find((r) => r.id === ids.company1)!;
    const other = Object.values(CompanyStatus).find(
      (st) => (st as string) !== own.status,
    )!;
    expect(
      (await s.companies.findAll({ ...page(), status: other }, ids.company1))
        .data,
    ).toEqual([]);
    expect(
      (
        await s.companies.findAll(
          { ...page(), status: own.status as string as CompanyStatus },
          ids.company1,
        )
      ).data.map((c) => c.id),
    ).toEqual([ids.company1]);

    const ok = plainToInstance(CompanyListQueryDto, { status: 'PENDING' });
    expect(await validate(ok)).toHaveLength(0);
    const bad = plainToInstance(CompanyListQueryDto, { status: 'pending' });
    expect((await validate(bad)).map((e) => e.property)).toEqual(['status']);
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

describe('Company registration: status, bank details and documents (decisions 2026-12-24)', () => {
  const superAdmin = {
    userId: ids.admin,
    role: 'SUPER_ADMIN',
    realm: 'SYSTEM',
  };
  const companyAdminOf = (companyId: string) => ({
    userId: ids.companyAdmin,
    role: 'COMPANY_ADMIN',
    realm: 'TRANSPORT_COMPANY',
    companyId,
  });
  const bank = {
    bankName: 'Awash Bank',
    bankAccountNumber: '01320123456700',
    bankAccountHolder: 'Registration Bus S.C.',
  };
  const upload = (name: string) => {
    const file = path.join(os.tmpdir(), `${randomUUID()}-${name}`);
    fs.writeFileSync(file, 'x');
    return { path: file, originalname: name } as Express.Multer.File;
  };
  const failure = async (fn: () => Promise<unknown>) => {
    const e = (await errorOf(fn)) as { status?: number; message?: string };
    return { status: e.status, message: e.message };
  };
  const bankOf = (id: string) =>
    prisma.transportCompany.findUniqueOrThrow({
      where: { id },
      select: {
        bankName: true,
        bankAccountNumber: true,
        bankAccountHolder: true,
      },
    });

  it('registers an ACTIVE company with bank details and documents', async () => {
    const logo = upload('logo.png');
    const license = upload('license.pdf');
    const tin = upload('tin.jpg');
    const result = (await s.companies.create(
      superAdmin,
      newCompany({
        licenseNumber: 'LIC-REG-1',
        name: 'Registration Bus',
        email: 'info@registration.test',
        phoneNumber: '0933200001',
        phone: '0933100001',
        adminEmail: 'admin@registration.test',
        description: undefined,
        website: undefined,
        alternativePhone: undefined,
        subcity: undefined,
        woreda: undefined,
        status: CompanyStatus.ACTIVE,
        ...bank,
        documentTypes: ['Business License', 'TIN Certificate'],
        documentDescriptions: ['Renewed 2026', ''],
      }),
      logo,
      [license, tin],
    )) as unknown as { company: Row & { id: string } };

    expect(result.company).toMatchObject({
      status: 'ACTIVE',
      bank: {
        bankName: 'Awash Bank',
        accountNumber: '01320123456700',
        accountHolder: 'Registration Bus S.C.',
      },
      documents: 2,
    });
    // the bank columns are only under `bank`
    expect(result.company).not.toHaveProperty('bankAccountNumber');

    const stored = await prisma.transportCompany.findUniqueOrThrow({
      where: { id: result.company.id },
      select: {
        status: true,
        approvedById: true,
        approvedAt: true,
        description: true,
        subcity: true,
      },
    });
    expect(stored).toMatchObject({
      status: 'ACTIVE',
      approvedById: ids.admin,
      description: null,
      subcity: null,
    });
    expect(stored.approvedAt).toBeInstanceOf(Date);

    const documents = await prisma.companyDocument.findMany({
      where: { companyId: result.company.id },
      orderBy: { type: 'asc' },
      select: {
        type: true,
        name: true,
        description: true,
        fileUrl: true,
        uploadedById: true,
      },
    });
    expect(documents).toEqual([
      {
        type: 'Business License',
        name: 'license.pdf',
        description: 'Renewed 2026',
        fileUrl: 'https://cdn.test/logo.png',
        uploadedById: ids.admin,
      },
      {
        type: 'TIN Certificate',
        name: 'tin.jpg',
        description: null,
        fileUrl: 'https://cdn.test/logo.png',
        uploadedById: ids.admin,
      },
    ]);
    expect(uploadImage).toHaveBeenCalledWith(license.path, 'company-documents');
    for (const f of [logo, license, tin]) {
      expect(fs.existsSync(f.path)).toBe(false);
    }

    // the detail (super admin) has the bank details and documents
    const detail = await s.companies.getCompanyById(result.company.id);
    expect(detail?.bank?.accountNumber).toBe('01320123456700');
    // and its company admin, with contact details only (no password)
    expect(detail?.admins).toEqual([
      expect.objectContaining({
        firstName: 'Jemal',
        lastName: 'Ali',
        email: 'admin@registration.test',
        phone: '0933100001',
        enabled: false, // as created by the registration
      }),
    ]);
    expect(Object.keys(detail!.admins[0]).sort()).toEqual([
      'email',
      'enabled',
      'firstName',
      'id',
      'lastLogin',
      'lastName',
      'phone',
    ]);
    expect(detail?.documents.map((d) => d.type).sort()).toEqual([
      'Business License',
      'TIN Certificate',
    ]);
    const listed = (await s.companies.findAll(page(), result.company.id)).data;
    expect(listed[0].bank?.bankName).toBe('Awash Bank');
  });

  it('a new company is PENDING by default, without bank details or documents', async () => {
    const result = (await s.companies.create(
      superAdmin,
      newCompany({
        licenseNumber: 'LIC-REG-2',
        name: 'Plain Registration Bus',
        email: 'info@plain.test',
        phoneNumber: '0933200002',
        phone: '0933100002',
        adminEmail: 'admin@plain.test',
      }),
    )) as unknown as { company: Row & { id: string } };
    expect(result.company).toMatchObject({
      status: 'PENDING',
      bank: null,
      documents: 0,
    });
    expect(
      (
        await prisma.transportCompany.findUniqueOrThrow({
          where: { id: result.company.id },
          select: { approvedById: true },
        })
      ).approvedById,
    ).toBeNull();
  });

  it('refuses part of the bank details or documents without types; nothing is kept', async () => {
    const before = await prisma.transportCompany.count();
    const doc = upload('permit.pdf');
    expect(
      await failure(() =>
        s.companies.create(
          superAdmin,
          newCompany({
            licenseNumber: 'LIC-REG-3',
            name: 'Half Bank Bus',
            phone: '0933100003',
            bankName: 'Awash Bank',
          }),
          undefined,
          [doc],
        ),
      ),
    ).toEqual({
      status: 400,
      message:
        'Give the bank name, the account number and the account holder name together.',
    });
    expect(fs.existsSync(doc.path)).toBe(false);

    const doc2 = upload('permit.pdf');
    expect(
      await failure(() =>
        s.companies.create(
          superAdmin,
          newCompany({
            licenseNumber: 'LIC-REG-3',
            name: 'Typeless Bus',
            phone: '0933100003',
          }),
          undefined,
          [doc2],
        ),
      ),
    ).toEqual({
      status: 400,
      message: 'Give one document type for each uploaded document.',
    });
    expect(fs.existsSync(doc2.path)).toBe(false);
    expect(await prisma.transportCompany.count()).toBe(before);
  });

  it('the company admin sets their own bank details, never another company’s', async () => {
    expect(
      await failure(() =>
        s.companies.updateTransportCompany(
          ids.company1,
          { bankName: 'Dashen Bank' },
          undefined,
          companyAdminOf(ids.company1),
        ),
      ),
    ).toEqual({
      status: 400,
      message:
        'Give the bank name, the account number and the account holder name together.',
    });
    expect(
      await s.companies.updateTransportCompany(
        ids.company1,
        { ...bank, bankName: 'Dashen Bank' },
        undefined,
        companyAdminOf(ids.company1),
      ),
    ).toMatchObject({ success: true });
    // one field at a time once all three are set
    await s.companies.updateTransportCompany(
      ids.company1,
      { bankAccountNumber: '5555666677' },
      undefined,
      companyAdminOf(ids.company1),
    );
    expect(await bankOf(ids.company1)).toEqual({
      bankName: 'Dashen Bank',
      bankAccountNumber: '5555666677',
      bankAccountHolder: 'Registration Bus S.C.',
    });

    const logo = upload('logo.png');
    expect(
      await failure(() =>
        s.companies.updateTransportCompany(
          ids.company2,
          { ...bank },
          logo,
          companyAdminOf(ids.company1),
        ),
      ),
    ).toEqual({
      status: 403,
      message: 'You can only change your own company.',
    });
    expect(fs.existsSync(logo.path)).toBe(false);
    expect((await bankOf(ids.company2)).bankName).toBeNull();

    // the super admin changes any company
    await s.companies.updateTransportCompany(
      ids.company2,
      { ...bank },
      undefined,
      superAdmin,
    );
    expect((await bankOf(ids.company2)).bankName).toBe('Awash Bank');
  });

  it('the update route is open to the company admin realm; the service keeps them to their company', () => {
    const handler = Object.getOwnPropertyDescriptor(
      TransportCompanyController.prototype,
      'updateTransportCompany',
    )?.value as (...args: never[]) => unknown;
    expect(new Reflector().get(ACCESS_KEY, handler)).toEqual({
      realms: ['SYSTEM', 'TRANSPORT_COMPANY'],
      roles: ['SUPER_ADMIN', 'COMPANY_ADMIN'],
      mode: 'AND',
    });
  });

  it('bank details never reach the shared company shape; the database keeps them whole', async () => {
    const row = await prisma.transportCompany.findUniqueOrThrow({
      where: { id: ids.company2 },
    });
    expect(row.bankAccountNumber).toBe('01320123456700');
    const shared = toTransportCompanyResponse(row);
    expect(shared).not.toHaveProperty('bankName');
    expect(shared).not.toHaveProperty('bankAccountNumber');
    expect(shared).not.toHaveProperty('bankAccountHolder');

    const e = await errorOf(
      () =>
        prisma.$executeRaw`UPDATE transport_companies SET "bankAccountHolder" = NULL WHERE id = ${ids.company2}::uuid`,
    );
    expect(JSON.stringify(e)).toContain(
      'CHK_transport_companies_bank_complete',
    );
  });

  it('the form fields: known banks, digit account numbers, empty fields as not sent', async () => {
    const errorsOf = async (plain: Record<string, unknown>) =>
      (await validate(plainToInstance(CreateTransportCompanyDTO, plain))).map(
        (e) => e.property,
      );
    const base = { ...newCompany() } as Record<string, unknown>;

    expect(await errorsOf({ ...base, bankName: 'Moon Bank' })).toEqual([
      'bankName',
    ]);
    expect(await errorsOf({ ...base, bankAccountNumber: '12AB' })).toEqual([
      'bankAccountNumber',
    ]);
    expect(await errorsOf({ ...base, status: 'GONE' })).toEqual(['status']);
    expect(await errorsOf({ ...base, documentTypes: 'Passport' })).toEqual([
      'documentTypes',
    ]);
    expect(
      await errorsOf({
        ...base,
        description: '',
        website: '  ',
        subcity: '',
        woreda: '',
        alternativePhone: '',
      }),
    ).toEqual([]);

    const dto = plainToInstance(CreateTransportCompanyDTO, {
      ...base,
      bankAccountNumber: '0132 0123-456700',
      documentTypes: 'Business License',
      documentDescriptions: '',
      website: '',
    });
    expect(dto.bankAccountNumber).toBe('01320123456700');
    expect(dto.documentTypes).toEqual(['Business License']);
    expect(dto.documentDescriptions).toBeUndefined();
    expect(dto.website).toBeUndefined();
  });
});

describe('Manage company status: reason, admin notifications and history (decisions 2026-12-25)', () => {
  const companyId = randomUUID();
  const adminA = randomUUID();
  const adminB = randomUUID();
  const sales = randomUUID();

  beforeAll(async () => {
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "tradeName", "phoneNumber", region,
                                       city, status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${companyId}::uuid, 'LIC-MANAGE', 'Abay Bus S.C.', 'Abay', '0911111111',
              'Amhara', 'Bahir Dar', 'PENDING'::transport_companies_status_enum, 7.5,
              ${day(1)}, ${day(1)})`;
    await seedUser(
      prisma,
      adminA,
      'Abebe',
      'abebe@abay.test',
      '0977000001',
      companyId,
      false,
      1,
      'COMPANY_ADMIN',
    );
    // An admin without an email address gets the SMS only.
    await seedUser(
      prisma,
      adminB,
      'Bethel',
      '',
      '0977000002',
      companyId,
      true,
      2,
      'COMPANY_ADMIN',
    );
    await prisma.user.update({ where: { id: adminB }, data: { email: null } });
    // Other staff are not told.
    await seedUser(
      prisma,
      sales,
      'Sami',
      'sami@abay.test',
      '0977000003',
      companyId,
      true,
      3,
    );
  });

  beforeEach(() => {
    mockedEmailConfigured.mockReturnValue(true);
    mockedSendEmail.mockImplementation(() => Promise.resolve(true));
  });

  const notificationsOf = () =>
    prisma.notification.findMany({
      where: { kind: 'company_status', phone: { startsWith: '09770' } },
      orderBy: [{ channel: 'asc' }, { phone: 'asc' }, { createdAt: 'asc' }],
      select: {
        channel: true,
        phone: true,
        email: true,
        message: true,
        status: true,
        lastError: true,
      },
    });

  it('without notifyAdmin nobody is told', async () => {
    const result = await s.companies.updateStatus(
      companyId,
      CompanyStatus.ACTIVE,
      ids.admin,
      { reason: 'Documents verified.' },
    );
    expect(result).toEqual({
      success: true,
      message: "'Company status updated successfully",
    });
    expect(mockedSendSMS).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(await notificationsOf()).toEqual([]);
  });

  it('notifyAdmin sends each company admin an SMS and, with an address, an email; both are recorded', async () => {
    const result = await s.companies.updateStatus(
      companyId,
      CompanyStatus.SUSPENDED,
      ids.admin,
      { reason: 'Unpaid platform fees.', notifyAdmin: true },
    );
    expect(result).toEqual({
      success: true,
      message: "'Company status updated successfully",
      notifications: {
        admins: 2,
        smsSent: 2,
        emailsAttempted: 1,
        emailsSent: 1,
      },
    });
    const smsA =
      'Dear Abebe Tester. The status of Abay Bus S.C. on Pro-Bus is now Suspended. Reason: Unpaid platform fees.';
    const smsB =
      'Dear Bethel Tester. The status of Abay Bus S.C. on Pro-Bus is now Suspended. Reason: Unpaid platform fees.';
    expect(
      sortBy(mockedSendSMS.mock.calls as unknown as string[][], (c) => c[0]),
    ).toEqual([
      ['0977000001', smsA],
      ['0977000002', smsB],
    ]);
    const emailText = [
      'Dear Abebe Tester,',
      '',
      'The status of Abay Bus S.C. on Pro-Bus is now Suspended. Its trips cannot be found or booked while it is suspended.',
      '',
      'Reason: Unpaid platform fees.',
      '',
      'Bookings already made are not changed.',
      '',
      'Pro-Bus',
    ].join('\n');
    expect(mockedSendEmail.mock.calls).toEqual([
      [
        'abebe@abay.test',
        'Abay Bus S.C.: company status changed to Suspended',
        emailText,
      ],
    ]);
    expect(await notificationsOf()).toEqual([
      {
        channel: 'sms',
        phone: '0977000001',
        email: null,
        message: smsA,
        status: 'sent',
        lastError: null,
      },
      {
        channel: 'sms',
        phone: '0977000002',
        email: null,
        message: smsB,
        status: 'sent',
        lastError: null,
      },
      {
        channel: 'email',
        phone: '0977000001',
        email: 'abebe@abay.test',
        message: emailText,
        status: 'sent',
        lastError: null,
      },
    ]);
  });

  it('without SMTP settings the email is recorded as failed and the SMS still goes; a failed SMS is retried', async () => {
    await prisma.notification.deleteMany({ where: { kind: 'company_status' } });
    mockedEmailConfigured.mockReturnValue(false);
    mockedSendEmail.mockImplementation(() => Promise.resolve(false));
    mockedSendSMS.mockImplementationOnce(() => Promise.resolve(false));

    const result = await s.companies.updateStatus(
      companyId,
      CompanyStatus.ACTIVE,
      ids.admin,
      { notifyAdmin: true },
    );
    expect(result.notifications).toEqual({
      admins: 2,
      smsSent: 1,
      emailsAttempted: 1,
      emailsSent: 0,
    });
    const rows = await prisma.notification.findMany({
      where: { kind: 'company_status' },
      select: {
        channel: true,
        status: true,
        nextAttemptAt: true,
        lastError: true,
        message: true,
      },
    });
    expect(
      sortBy(
        rows.map((r) => ({
          channel: r.channel,
          status: r.status,
          retry: r.nextAttemptAt !== null,
          lastError: r.lastError,
        })),
        (r) => `${r.channel}${r.status}`,
      ),
    ).toEqual([
      {
        channel: 'email',
        status: 'failed',
        retry: false,
        lastError: 'Email is not configured (SMTP settings are missing).',
      },
      {
        channel: 'sms',
        status: 'pending',
        retry: true,
        lastError: 'The SMS provider did not accept the message.',
      },
      { channel: 'sms', status: 'sent', retry: false, lastError: null },
    ]);
    // No reason given: the message has none.
    for (const row of rows) {
      expect(row.message).not.toContain('Reason');
    }
  });

  it('the scheduler retries only SMS: a pending email row is never claimed', async () => {
    const [email] = await prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO notifications (kind, channel, phone, email, message, status, "nextAttemptAt")
      VALUES ('company_status', 'email', '0977000001', 'abebe@abay.test', 'x',
              'pending', now() - interval '1 hour')
      RETURNING id`;
    await prisma.notification.updateMany({
      where: { kind: 'company_status', channel: 'sms', status: 'pending' },
      data: { nextAttemptAt: new Date(Date.now() - 60_000) },
    });
    const { claimed } = await deliverDue(prisma, 50);
    expect(claimed).toBe(1);
    expect(mockedSendSMS).toHaveBeenCalledTimes(1);
    expect(mockedSendEmail).not.toHaveBeenCalled();
    expect(
      (
        await prisma.notification.findUniqueOrThrow({
          where: { id: email.id },
        })
      ).status,
    ).toBe('pending');
    await prisma.notification.delete({ where: { id: email.id } });
  });

  it('a company without admins: nothing is sent', async () => {
    const result = await s.companies.updateStatus(
      ids.company1,
      CompanyStatus.ACTIVE,
      ids.admin,
      { notifyAdmin: true },
    );
    // company1's admin (Cora) is told; a company with no admin gets zero.
    expect(result.notifications?.admins).toBe(1);
    const lonely = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "tradeName", "phoneNumber", region,
                                       city, status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${lonely}::uuid, 'LIC-LONELY', 'Lonely Bus', 'Lonely', '0911111111',
              'Amhara', 'Gondar', 'PENDING'::transport_companies_status_enum, 7.5,
              ${day(1)}, ${day(1)})`;
    mockedSendSMS.mockClear();
    expect(
      (
        await s.companies.updateStatus(
          lonely,
          CompanyStatus.ACTIVE,
          ids.admin,
          {
            notifyAdmin: true,
          },
        )
      ).notifications,
    ).toEqual({ admins: 0, smsSent: 0, emailsAttempted: 0, emailsSent: 0 });
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('an unknown company changes nothing and tells nobody', async () => {
    expect(
      await s.companies.updateStatus(
        randomUUID(),
        CompanyStatus.SUSPENDED,
        ids.admin,
        { reason: 'x', notifyAdmin: true },
      ),
    ).toEqual({ success: false, message: 'Company status update failed' });
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('the controller takes reason or the older rejectionReason, not two different ones', async () => {
    const controller = new TransportCompanyController(s.companies);
    const actor = { userId: ids.admin, role: 'SUPER_ADMIN' } as never;
    const body = (b: object) =>
      plainToInstance(UpdateTransportCompanyStatusDTO, b);
    expect(
      await errorOf(() =>
        controller.updateStatus(
          companyId,
          actor,
          body({
            status: 'REJECTED',
            reason: 'One reason',
            rejectionReason: 'Another reason',
          }),
        ),
      ),
    ).toEqual({
      error: 'BadRequestException',
      status: 400,
      message:
        'Send the reason as reason or rejectionReason, not two different ones.',
    });
    await controller.updateStatus(
      companyId,
      actor,
      body({ status: 'REJECTED', rejectionReason: 'Fake licence' }),
    );
    expect(
      await prisma.transportCompany.findUniqueOrThrow({
        where: { id: companyId },
        select: { status: true, rejectionReason: true },
      }),
    ).toEqual({ status: 'REJECTED', rejectionReason: 'Fake licence' });
    expect(mockedSendSMS).not.toHaveBeenCalled();
  });

  it('the audit entry has the previous status, the reason and whether the admins were told', async () => {
    const [entry] = await prisma.auditLog.findMany({
      where: { entityId: companyId, action: 'company.status_changed' },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    expect(entry.details).toEqual({
      status: 'REJECTED',
      previousStatus: 'ACTIVE',
      rejected: true,
      reason: 'Fake licence',
      notifyAdmin: false,
    });
  });

  it('status history: newest first, with the reason and who made the change', async () => {
    await prisma.auditLog.create({
      data: {
        actorId: ids.admin,
        actorRole: 'SUPER_ADMIN',
        action: 'company.created',
        entityType: 'company',
        entityId: companyId,
        companyId,
        createdAt: day(1),
        details: { adminUserId: adminA, status: 'PENDING', documents: 0 },
      },
    });
    // An entry from before 2026-12-25: no reason, and the system as actor.
    await prisma.auditLog.create({
      data: {
        actorId: null,
        action: 'company.status_changed',
        entityType: 'company',
        entityId: companyId,
        companyId,
        createdAt: day(2),
        details: { status: 'INACTIVE', rejected: false },
      },
    });
    // Other actions are not part of it.
    await prisma.auditLog.create({
      data: {
        actorId: ids.admin,
        action: 'company.updated',
        entityType: 'company',
        entityId: companyId,
        companyId,
        createdAt: day(3),
      },
    });

    const history = await s.companies.statusHistory(companyId);
    const ada = {
      id: ids.admin,
      firstName: 'Ada',
      lastName: 'Tester',
      role: 'SUPER_ADMIN',
    };
    expect(
      history.map(({ action, status, previousStatus, reason, actor }) => ({
        action,
        status,
        previousStatus,
        reason,
        actor,
      })),
    ).toEqual([
      {
        action: 'company.status_changed',
        status: 'REJECTED',
        previousStatus: 'ACTIVE',
        reason: 'Fake licence',
        actor: ada,
      },
      {
        action: 'company.status_changed',
        status: 'ACTIVE',
        previousStatus: 'SUSPENDED',
        reason: null,
        actor: ada,
      },
      {
        action: 'company.status_changed',
        status: 'SUSPENDED',
        previousStatus: 'ACTIVE',
        reason: 'Unpaid platform fees.',
        actor: ada,
      },
      {
        action: 'company.status_changed',
        status: 'ACTIVE',
        previousStatus: 'PENDING',
        reason: 'Documents verified.',
        actor: ada,
      },
      {
        action: 'company.status_changed',
        status: 'INACTIVE',
        previousStatus: null,
        reason: null,
        actor: null,
      },
      {
        action: 'company.created',
        status: 'PENDING',
        previousStatus: null,
        reason: null,
        actor: ada,
      },
    ]);
    expect(history[0].at).toBeInstanceOf(Date);

    expect(
      await errorOf(() => s.companies.statusHistory(randomUUID())),
    ).toEqual({
      error: 'NotFoundException',
      status: 404,
      message: 'Transport company not found.',
    });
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
      WHERE a."entityType" = 'company'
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

describe('Driver ↔ bus assignment pages (decisions 2026-12-27)', () => {
  const x = {
    company: randomUUID(),
    admin: randomUUID(),
    u1: randomUUID(),
    u2: randomUUID(),
    d1: randomUUID(),
    d2: randomUUID(),
    b1: randomUUID(),
    b2: randomUUID(),
    city1: randomUUID(),
    city2: randomUUID(),
    term1: randomUUID(),
    term2: randomUUID(),
    route: randomUUID(),
    trip: randomUUID(),
  };
  const admin = {
    userId: x.admin,
    role: 'COMPANY_ADMIN',
    realm: 'TRANSPORT_COMPANY',
    companyId: x.company,
  };
  let svc: DriverAssignmentService;
  const audits = () =>
    prisma.auditLog.findMany({
      where: { companyId: x.company, action: { startsWith: 'bus.driver_' } },
      orderBy: { createdAt: 'asc' },
      select: { action: true, entityId: true, details: true },
    });

  beforeAll(async () => {
    svc = new DriverAssignmentService(prisma);
    await prisma.$executeRaw`
      INSERT INTO transport_companies (id, "licenseNumber", name, "tradeName", "phoneNumber", region,
                                       city, status, "commissionValue", "createdAt", "updatedAt")
      VALUES (${x.company}::uuid, 'LIC-ASSIGN', 'Assignment Test Lines', 'AssignTest', '0911111111', 'Amhara',
              'Gondar', 'ACTIVE'::transport_companies_status_enum, 7.5, ${day(1)}, ${day(1)})`;
    await seedUser(
      prisma,
      x.admin,
      'Zara',
      'zara@zemen.test',
      '0966000001',
      x.company,
      true,
      1,
      'COMPANY_ADMIN',
    );
    await seedUser(
      prisma,
      x.u1,
      'Yonas',
      'yonas@zemen.test',
      '0966000002',
      x.company,
      true,
      1,
      'DRIVER',
    );
    await seedUser(
      prisma,
      x.u2,
      'Getachew',
      'getachew@zemen.test',
      '0966000003',
      x.company,
      true,
      1,
      'DRIVER',
    );
    await prisma.$executeRaw`
      INSERT INTO drivers (id, "companyId", "userId", "licenseNumber", "licenseClass", status,
                           "createdById", "drivingLicensIssuedOn", "drivingLicenseExpresOn")
      VALUES (${x.d1}::uuid, ${x.company}::uuid, ${x.u1}::uuid, 'Z-1', 'C', 'ACTIVE', ${x.admin}::uuid, ${day(20)}, ${day(21)}),
             (${x.d2}::uuid, ${x.company}::uuid, ${x.u2}::uuid, 'Z-2', 'C', 'ACTIVE', ${x.admin}::uuid, ${day(20)}, ${day(21)})`;
    await prisma.$executeRaw`
      INSERT INTO buses (id, "companyId", "busModelId", "plateNumber", "busNumber", "createdById")
      VALUES (${x.b1}::uuid, ${x.company}::uuid, ${ids.model1}::uuid, 'ZZ-1', '501', ${x.admin}::uuid),
             (${x.b2}::uuid, ${x.company}::uuid, ${ids.model1}::uuid, 'ZZ-2', '502', ${x.admin}::uuid)`;
    await prisma.$executeRaw`
      INSERT INTO cities (id, region, "cityName") VALUES
        (${x.city1}::uuid, 'Amhara', 'Gondar Z'), (${x.city2}::uuid, 'Amhara', 'Bahir Dar Z')`;
    await prisma.$executeRaw`
      INSERT INTO terminals (id, name, "isActive", "cityId") VALUES
        (${x.term1}::uuid, 'Piazza Z', true, ${x.city1}::uuid), (${x.term2}::uuid, 'Main Z', true, ${x.city2}::uuid)`;
    await prisma.$executeRaw`
      INSERT INTO routes (id, "companyId", "originCityId", "originTerminalId", "destinationCityId",
                          "destinationTerminalId", distance, price, "isActive", "estimatedDurationMinutes")
      VALUES (${x.route}::uuid, ${x.company}::uuid, ${x.city1}::uuid, ${x.term1}::uuid, ${x.city2}::uuid,
              ${x.term2}::uuid, 180, 400, true, 180)`;
  });

  it('overview: drivers and buses with who drives what, and the upcoming trips per bus', async () => {
    await svc.assign(admin, x.b1, x.d1);
    const dep = new Date(Date.now() + 2 * 86_400_000);
    await prisma.$executeRaw`
      INSERT INTO trips (id, "companyId", "routeId", "busId", "driverId", "originCityId",
                         "originTerminalId", "destinationCityId", "destinationTerminalId",
                         "baseFare", "currentFare", status, "departureTime", "arrivalTime")
      VALUES (${x.trip}::uuid, ${x.company}::uuid, ${x.route}::uuid, ${x.b1}::uuid, ${x.d1}::uuid,
              ${x.city1}::uuid, ${x.term1}::uuid, ${x.city2}::uuid, ${x.term2}::uuid, 400, 400,
              'scheduled', ${dep}, ${new Date(dep.getTime() + 3 * 3_600_000)})`;
    const o = await svc.overview(admin);
    expect(
      o.drivers.map((d) => [d.name, d.bus?.busNumber ?? null, d.userId]),
    ).toEqual([
      ['Getachew Tester', null, x.u2],
      ['Yonas Tester', '501', x.u1],
    ]);
    expect(
      o.buses.map((b) => [
        b.busNumber,
        b.driver?.name ?? null,
        b.upcomingTrips,
      ]),
    ).toEqual([
      ['501', 'Yonas Tester', 1],
      ['502', null, 0],
    ]);
    expect(
      await errorOf(() => svc.overview({ ...admin, companyId: null })),
    ).toMatchObject({ status: 403 });
  });

  it('assign: moves the driver off their old bus and the old driver off the bus; trips keep their driver', async () => {
    // Getachew takes bus 501 (Yonas leaves it); then Yonas takes 502.
    const r1 = await svc.assign(admin, x.b1, x.d2);
    expect(r1).toMatchObject({
      busId: x.b1,
      driver: { id: x.d2, name: 'Getachew Tester' },
      previousDriverId: x.d1,
    });
    // Getachew moves to 502: 501 is left without a driver.
    const r2 = await svc.assign(admin, x.b2, x.d2);
    expect(r2).toMatchObject({
      previousDriverId: null,
      driverPreviousBusId: x.b1,
    });
    const active = await prisma.driverBus.findMany({
      where: { isActive: true, busId: { in: [x.b1, x.b2] } },
      select: { busId: true, driverId: true },
    });
    expect(active).toEqual([{ busId: x.b2, driverId: x.d2 }]);
    expect(
      (await prisma.trip.findUniqueOrThrow({ where: { id: x.trip } })).driverId,
    ).toBe(x.d1);
    expect(await errorOf(() => svc.assign(admin, x.b2, x.d2))).toMatchObject({
      status: 409,
      message: 'Getachew Tester already drives bus 502.',
    });
  });

  it('assign and remove stay in the company; remove needs a driver; every change is audited', async () => {
    expect(
      await errorOf(() => svc.assign(admin, ids.bus1, x.d1)),
    ).toMatchObject({ status: 404, message: 'Bus not found.' });
    expect(
      await errorOf(() => svc.assign(admin, x.b1, ids.driver1)),
    ).toMatchObject({ status: 404, message: 'Driver not found.' });
    expect(await svc.remove(admin, x.b2)).toEqual({
      busId: x.b2,
      removedDriverId: x.d2,
    });
    expect(await errorOf(() => svc.remove(admin, x.b2))).toMatchObject({
      status: 409,
      message: 'Bus 502 has no driver assigned.',
    });
    expect(await errorOf(() => svc.remove(admin, ids.bus1))).toMatchObject({
      status: 404,
    });
    expect(await audits()).toEqual([
      {
        action: 'bus.driver_assigned',
        entityId: x.b1,
        details: {
          driverId: x.d1,
          previousDriverId: null,
          driverPreviousBusId: null,
        },
      },
      {
        action: 'bus.driver_assigned',
        entityId: x.b1,
        details: {
          driverId: x.d2,
          previousDriverId: x.d1,
          driverPreviousBusId: null,
        },
      },
      {
        action: 'bus.driver_assigned',
        entityId: x.b2,
        details: {
          driverId: x.d2,
          previousDriverId: null,
          driverPreviousBusId: x.b1,
        },
      },
      {
        action: 'bus.driver_removed',
        entityId: x.b2,
        details: { driverId: x.d2 },
      },
    ]);
  });

  it('the old POST /drivers/assign-bus/:id is audited too', async () => {
    await s.driverController.assignBus(admin as unknown as AuthUser, x.d1, {
      busId: x.b2,
    });
    expect((await audits()).at(-1)).toEqual({
      action: 'bus.driver_assigned',
      entityId: x.b2,
      details: {
        driverId: x.d1,
        previousDriverId: null,
        driverPreviousBusId: null,
      },
    });
  });

  it('access: company admin only, for reads and writes', () => {
    const reflector = new Reflector();
    const adminOnly = {
      mode: 'AND',
      realms: ['TRANSPORT_COMPANY'],
      roles: ['COMPANY_ADMIN'],
    };
    for (const name of [
      'assignmentOverview',
      'assignBusDriver',
      'removeBusDriver',
      'assignBus',
    ] as const) {
      const handler = Object.getOwnPropertyDescriptor(
        DriverController.prototype,
        name,
      )!.value as () => unknown;
      expect(reflector.get<unknown>(ACCESS_KEY, handler)).toEqual(adminOnly);
    }
  });
});
