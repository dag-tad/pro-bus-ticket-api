import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CreateDriverDTO } from 'src/dto/create-driver.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { DriverStatus } from 'src/enums/driver-status.enum';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import { DriverStatus as DbDriverStatus } from 'src/generated/prisma/enums';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { companyFilter } from 'src/common/company-scope';
import { auditActor, recordAudit } from 'src/audit/audit-log';
import {
  toTransportCompanyResponse,
  userPublicSelect,
} from 'src/prisma/selects';

/**
 * The fields TypeORM selected for the driver list and detail. `userId` and
 * `companyId` were not selected (the controller's `userId`/`companyId` were always
 * undefined), and the bus `model` relation was never loaded.
 */
const driverBusSelect = {
  id: true,
  isActive: true,
  assignedAt: true,
  unassignedAt: true,
  bus: { select: { id: true, plateNumber: true, busNumber: true } },
} satisfies Prisma.DriverBusSelect;

const driverFields = {
  id: true,
  licenseNumber: true,
  licenseClass: true,
  status: true,
  drivingLicensIssuedOn: true,
  drivingLicenseExpresOn: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.DriverSelect;

const driverListSelect = {
  ...driverFields,
  user: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      phone: true,
      email: true,
      profilePictureUrl: true,
    },
  },
  driverBuses: { select: driverBusSelect },
} satisfies Prisma.DriverSelect;

const driverDetailSelect = {
  ...driverFields,
  user: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      phone: true,
      email: true,
      gender: true,
      profilePictureUrl: true,
    },
  },
  driverBuses: { select: driverBusSelect },
} satisfies Prisma.DriverSelect;

export type DriverDetail = Prisma.DriverGetPayload<{
  select: typeof driverDetailSelect;
}>;
type DriverListRow = Prisma.DriverGetPayload<{
  select: typeof driverListSelect;
}>;
export type DriverRow = Prisma.DriverGetPayload<object>;

export type DriverListItem = Omit<DriverListRow, 'driverBuses'> & {
  assignedBus: {
    id: string;
    plateNumber: string;
    busNumber: string;
    assignedAt: Date;
    isActive: boolean;
  } | null;
};

type SortField = Prisma.DriverOrderByWithRelationInput;

/**
 * Sort keys of the driver list. Unknown keys fall back to createdAt, as before.
 * `plateNumber` and `busNumber` (a driver can have many bus assignments) cannot be
 * ordered on directly; nothing sends them, and they now fall back to createdAt too.
 */
const SORT_FIELDS: Record<string, (dir: Prisma.SortOrder) => SortField> = {
  firstName: (dir) => ({ user: { firstName: dir } }),
  lastName: (dir) => ({ user: { lastName: dir } }),
  phone: (dir) => ({ user: { phone: dir } }),
  licenseNumber: (dir) => ({ licenseNumber: dir }),
  licenseClass: (dir) => ({ licenseClass: dir }),
  status: (dir) => ({ status: dir }),
  createdAt: (dir) => ({ createdAt: dir }),
  updatedAt: (dir) => ({ updatedAt: dir }),
};

const toDbDriverStatus = (status: DriverStatus) =>
  status as string as DbDriverStatus;

@Injectable()
export class DriverService {
  constructor(private readonly prisma: PrismaService) {}

  async paginate(
    companyId: string,
    options: PaginationDto,
  ): Promise<PaginatedResponse<DriverListItem>> {
    const {
      page = 1,
      limit = 10,
      search,
      sortBy = 'createdAt',
      sortOrder = 'DESC',
    } = options;

    // TypeORM compared companyId with NULL for a user without a company: no rows.
    if (!companyId) {
      return buildPaginatedResponse([], 0, page, limit);
    }

    const contains = (value: string) => ({
      contains: value,
      mode: 'insensitive' as const,
    });
    const where: Prisma.DriverWhereInput = {
      companyId,
      ...(search
        ? {
            OR: [
              { user: { firstName: contains(search) } },
              { user: { lastName: contains(search) } },
              { user: { phone: contains(search) } },
              { licenseNumber: contains(search) },
              { licenseClass: contains(search) },
              {
                driverBuses: {
                  some: { bus: { plateNumber: contains(search) } },
                },
              },
              {
                driverBuses: { some: { bus: { busNumber: contains(search) } } },
              },
            ],
          }
        : {}),
    };

    const direction: Prisma.SortOrder = sortOrder === 'ASC' ? 'asc' : 'desc';
    const sortField = (SORT_FIELDS[sortBy] ?? SORT_FIELDS.createdAt)(direction);

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.driver.findMany({
        where,
        select: driverListSelect,
        orderBy: [sortField, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.driver.count({ where }),
    ]);

    // Only the active bus assignment is returned.
    const data = rows.map(({ driverBuses, ...driver }) => {
      const active = driverBuses.find((db) => db.isActive === true);
      return {
        ...driver,
        assignedBus: active
          ? {
              id: active.bus.id,
              plateNumber: active.bus.plateNumber,
              busNumber: active.bus.busNumber,
              assignedAt: active.assignedAt,
              isActive: active.isActive,
            }
          : null,
      };
    });

    return buildPaginatedResponse(data, totalItems, page, limit);
  }

  /** `companyId` is the caller's scope (F16): null for a super admin. */
  async getDriverById(
    id: string,
    companyId: string | null = null,
  ): Promise<DriverDetail | null> {
    return this.prisma.driver.findFirst({
      where: { id, ...companyFilter(companyId) },
      select: driverDetailSelect,
    });
  }

  /**
   * Kept as before: rejections are returned (sent with status 201), not thrown.
   */
  async createDriver(
    createdById: string,
    companyId: string,
    data: CreateDriverDTO,
  ) {
    const {
      userId,
      drivingLicenseExpiredOn,
      drivingLicenseIssuedOn,
      licenseClass,
      licenseNumber,
    } = data;

    // As in TypeORM, a missing company id means no company filter here.
    const companyFilter = companyId || undefined;

    const driver = await this.prisma.driver.findFirst({
      where: { userId, companyId: companyFilter },
      select: { id: true },
    });
    if (driver) {
      throw new ConflictException('This user is already a driver.');
    }

    const createdBy = await this.prisma.user.findUnique({
      where: { id: createdById },
      select: { id: true },
    });
    if (!createdBy) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    const user = await this.prisma.user.findFirst({
      where: { id: userId, companyId: companyFilter, enabled: true },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException(
        'The selected user is not found or not active.',
      );
    }

    // Without a company id TypeORM matched the first ACTIVE company and made the
    // user a driver there; a company id is now required.
    const company = companyId
      ? await this.prisma.transportCompany.findFirst({
          where: { id: companyId, status: 'ACTIVE' },
          select: { id: true },
        })
      : null;
    if (!company) {
      throw new NotFoundException(
        'The selected company is not found or not active.',
      );
    }

    const created = await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { role: 'DRIVER', realm: 'TRANSPORT_COMPANY' },
      });

      return tx.driver.create({
        data: {
          userId,
          companyId: company.id,
          licenseClass,
          licenseNumber,
          drivingLicensIssuedOn: drivingLicenseIssuedOn,
          drivingLicenseExpresOn: drivingLicenseExpiredOn,
          createdById,
        },
        include: {
          company: true,
          // Without password, passwordHistory, fanNumber (F13 / D7).
          createdBy: { select: userPublicSelect },
        },
      });
    });

    return {
      ...created,
      company: toTransportCompanyResponse(created.company),
    };
  }

  /**
   * The driver and the bus must be in the caller's scope (F16; null for a super
   * admin) and belong to the same company: another company's driver or bus is
   * not found.
   */
  async assignDriverToBus(data: {
    driverId: string;
    busId: string;
    userId?: string;
    companyId?: string | null;
    /** Recorded in the audit log (user decision 2026-12-27: every change is audited). */
    actor?: { userId?: string; role?: string | null } | null;
  }) {
    const { driverId, busId } = data;
    const scope = companyFilter(data.companyId ?? null);
    const [driver, bus] = await Promise.all([
      this.prisma.driver.findFirst({
        where: { id: driverId, ...scope },
        select: { companyId: true },
      }),
      this.prisma.bus.findFirst({
        where: { id: busId, ...scope },
        select: { companyId: true },
      }),
    ]);
    if (!driver) {
      throw new NotFoundException('Driver not found.');
    }
    if (!bus) {
      throw new NotFoundException('Bus not found.');
    }
    if (driver.companyId !== bus.companyId) {
      throw new BadRequestException(
        'The driver and the bus belong to different companies.',
      );
    }
    const now = new Date();

    return this.prisma.$transaction(async (tx) => {
      const [busCurrent, driverCurrent] = await Promise.all([
        tx.driverBus.findFirst({
          where: { busId, isActive: true },
          select: { driverId: true },
        }),
        tx.driverBus.findFirst({
          where: { driverId, isActive: true },
          select: { busId: true },
        }),
      ]);

      // End the driver's current assignment.
      await tx.driverBus.updateMany({
        where: { driverId, isActive: true },
        data: { isActive: false, unassignedAt: now },
      });

      // End the bus's current assignment.
      await tx.driverBus.updateMany({
        where: { busId, isActive: true },
        data: { isActive: false, unassignedAt: now },
      });

      const created = await tx.driverBus.create({
        data: { driverId, busId, isActive: true, assignedAt: now },
      });
      await recordAudit(tx, {
        actor: auditActor(data.actor ?? data.userId ?? null),
        action: 'bus.driver_assigned',
        entityType: 'bus',
        entityId: busId,
        companyId: bus.companyId,
        details: {
          driverId,
          previousDriverId: busCurrent?.driverId ?? null,
          driverPreviousBusId: driverCurrent?.busId ?? null,
        },
      });
      return created;
    });
  }

  /**
   * Kept as before: rejections are returned (sent with status 201), not thrown.
   */
  async updateStatus(data: {
    companyId: string;
    driverId: string;
    status: DriverStatus;
  }) {
    const { companyId, driverId, status } = data;

    // As in TypeORM, a missing company id means no company filter.
    const driver = await this.prisma.driver.findFirst({
      where: { id: driverId, companyId: companyId || undefined },
      select: { id: true },
    });

    if (!driver) {
      throw new NotFoundException(`Driver not found.`);
    }

    await this.prisma.driver.updateMany({
      where: { id: driverId },
      data: { status: toDbDriverStatus(status), updatedAt: new Date() },
    });

    return await this.prisma.driver.findUnique({ where: { id: driverId } });
  }
}
