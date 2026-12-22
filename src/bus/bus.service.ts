import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CreateBusModelDTO, UpdateBusModelDTO } from 'src/dto/bus-model.dto';
import { CreateBusDTO } from 'src/dto/create-bus.dto';
import { BusStatus } from 'src/enums/bus-status.enum';
import { PaginationDto } from 'src/dto/pagination.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { DuplicateBusDTO } from 'src/dto/duplicate-bus.dto';
import { UpdateBusDTO } from 'src/dto/update-bus.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import {
  BusClass as DbBusClass,
  BusStatus as DbBusStatus,
  FuelType as DbFuelType,
} from 'src/generated/prisma/enums';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';
import { companyFilter } from 'src/common/company-scope';
import {
  TransportCompanyRow,
  toTransportCompanyResponse,
  userPublicSelect,
} from 'src/prisma/selects';

// Bus and BusModel entities declare every column, so rows are returned whole.
const BUS_SORT_FIELDS = [
  'id',
  'companyId',
  'busModelId',
  'plateNumber',
  'busNumber',
  'status',
  'createdById',
  'updatedById',
  'createdAt',
  'updatedAt',
] as const;

const BUS_MODEL_SORT_FIELDS = [
  'id',
  'model',
  'manufacturer',
  'yearOfManufacture',
  'totalSeats',
  'class',
  'fuelType',
  'description',
  'enabled',
  'createdById',
  'updatedById',
  'createdAt',
  'updatedAt',
] as const;

const busListInclude = {
  createdBy: { select: userPublicSelect },
  updatedBy: { select: userPublicSelect },
  model: true,
  company: true,
} satisfies Prisma.BusInclude;

const busDetailInclude = {
  model: true,
  company: true,
  createdBy: { select: userPublicSelect },
} satisfies Prisma.BusInclude;

const busWithModelInclude = {
  model: true,
  company: true,
} satisfies Prisma.BusInclude;

type BusListRow = Prisma.BusGetPayload<{ include: typeof busListInclude }>;
type BusDetailRow = Prisma.BusGetPayload<{ include: typeof busDetailInclude }>;
type BusWithModelRow = Prisma.BusGetPayload<{
  include: typeof busWithModelInclude;
}>;

/** commissionValue is a Decimal: keep the "7.50" format TypeORM returned. */
function withCompany<T extends { company: TransportCompanyRow }>(row: T) {
  return { ...row, company: toTransportCompanyResponse(row.company) };
}

export type BusListResponse = ReturnType<typeof withCompany<BusListRow>>;
export type BusDetailResponse = ReturnType<typeof withCompany<BusDetailRow>>;
export type BusWithModelResponse = ReturnType<
  typeof withCompany<BusWithModelRow>
>;
export type BusRow = Prisma.BusGetPayload<object>;
export type BusModelRow = Prisma.BusModelGetPayload<object>;
export type BusModelWithCreatorRow = Prisma.BusModelGetPayload<{
  include: { createdBy: { select: typeof userPublicSelect } };
}>;

const toDbBusStatus = (status: BusStatus) => status as string as DbBusStatus;

/** JSON column input: plain data (request DTOs are class-transformer instances). */
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

/**
 * Bus model columns a client may set. The controller takes the body as `any`, and
 * TypeORM wrote every entity property in it (for example `enabled` or `id`) and
 * failed with a 500 on unknown keys; now only these fields are written.
 */
function busModelData(
  data: Partial<CreateBusModelDTO> & { description?: string },
) {
  return {
    model: data.model,
    manufacturer: data.manufacturer,
    yearOfManufacture: data.yearOfManufacture,
    totalSeats: data.totalSeats,
    class: data.class as string as DbBusClass | undefined,
    fuelType: data.fuelType as string as DbFuelType | undefined,
    seatLayout:
      data.seatLayout === undefined ? undefined : json(data.seatLayout),
    amenities: data.amenities === undefined ? undefined : json(data.amenities),
    description: data.description,
  };
}

@Injectable()
export class BusService {
  constructor(private readonly prisma: PrismaService) {}

  async findAllBusses(
    options: PaginationDto,
    companyId?: string,
  ): Promise<PaginatedResponse<BusListResponse>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder } = options;
    const orderBy = resolveSort(
      sortBy,
      sortOrder,
      BUS_SORT_FIELDS,
      'createdAt',
    );

    // TypeORM searched a `name` column that buses do not have (every search was a
    // 500); search the plate and bus numbers instead.
    const where: Prisma.BusWhereInput = {
      ...(companyId ? { companyId } : {}),
      ...(search
        ? {
            OR: [
              { plateNumber: { contains: search, mode: 'insensitive' } },
              { busNumber: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.bus.findMany({
        where,
        include: busListInclude,
        orderBy,
        ...toSkipTake(page, limit),
      }),
      this.prisma.bus.count({ where }),
    ]);

    return buildPaginatedResponse(
      rows.map((row) => withCompany(row)),
      totalItems,
      page,
      limit,
    );
  }

  async findAllModels(
    options: PaginationDto,
  ): Promise<PaginatedResponse<BusModelWithCreatorRow>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder } = options;
    const orderBy = resolveSort(
      sortBy,
      sortOrder,
      BUS_MODEL_SORT_FIELDS,
      'createdAt',
    );

    // TypeORM searched a `name` column that bus models do not have (every search
    // was a 500); search the model and manufacturer instead.
    const where: Prisma.BusModelWhereInput = search
      ? {
          OR: [
            { model: { contains: search, mode: 'insensitive' } },
            { manufacturer: { contains: search, mode: 'insensitive' } },
          ],
        }
      : {};

    const [data, totalItems] = await this.prisma.$transaction([
      this.prisma.busModel.findMany({
        where,
        include: { createdBy: { select: userPublicSelect } },
        orderBy,
        ...toSkipTake(page, limit),
      }),
      this.prisma.busModel.count({ where }),
    ]);

    return buildPaginatedResponse(data, totalItems, page, limit);
  }

  /**
   * `companyId` is the caller's scope (F16): null for a super admin, the own
   * company for company staff. Another company's bus is not found.
   */
  async getBusById(
    id: string,
    companyId: string | null = null,
  ): Promise<BusDetailResponse | null> {
    const bus = await this.prisma.bus.findFirst({
      where: { id, ...companyFilter(companyId) },
      include: busDetailInclude,
    });
    return bus && withCompany(bus);
  }

  async getBusModelById(id: string): Promise<BusModelRow | null> {
    return this.prisma.busModel.findUnique({ where: { id } });
  }

  private async userExists(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    return user !== null;
  }

  private async findCompanyId(companyId: string): Promise<string | null> {
    const company = await this.prisma.transportCompany.findUnique({
      where: { id: companyId },
      select: { id: true },
    });
    return company?.id ?? null;
  }

  private async findBusWithModel(
    id: string,
  ): Promise<BusWithModelResponse | null> {
    const bus = await this.prisma.bus.findUnique({
      where: { id },
      include: busWithModelInclude,
    });
    return bus && withCompany(bus);
  }

  async create(data: {
    userId: string;
    bus: CreateBusDTO;
    companyId: string;
  }): Promise<BusWithModelResponse | null | undefined> {
    const { userId, bus: _bus, companyId } = data;

    if (!userId) return undefined;

    if (!(await this.userExists(userId))) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    let company: string | null = null;
    if (companyId) {
      company = await this.findCompanyId(companyId);
      if (!company) {
        throw new NotFoundException(`Company not found.`);
      }
    }

    const existingBus = await this.prisma.bus.findUnique({
      where: { plateNumber: _bus.plateNumber },
      select: { id: true },
    });
    if (existingBus) {
      throw new BadRequestException(
        `Bus with plate number ${_bus.plateNumber} already exists`,
      );
    }

    const saved = await this.prisma.bus.create({
      data: {
        plateNumber: _bus.plateNumber,
        busNumber: _bus.busNumber,
        busModelId: _bus.busModelId,
        seatLayout: json(_bus.seatLayout),
        status: toDbBusStatus(BusStatus.ACTIVE),
        // As before, a missing company fails in the database (companyId is NOT NULL).
        companyId: company as string,
        createdById: userId,
      },
      select: { id: true },
    });

    return this.findBusWithModel(saved.id);
  }

  async update(data: {
    id: string;
    userId: string;
    bus: UpdateBusDTO;
    companyId: string | null;
  }): Promise<BusRow[]> {
    const { id, userId, bus, companyId } = data;
    const { busModelId, plateNumber, busNumber, seatLayout, applyForAll } = bus;

    if (!(await this.userExists(userId))) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    // `companyId` is the caller's scope (F16): another company's bus is not
    // found, so a company admin cannot change it by sending its id.
    const existingBus = await this.prisma.bus.findFirst({
      where: { id, ...companyFilter(companyId) },
    });
    if (!existingBus) {
      throw new NotFoundException(`Bus not found`);
    }

    // applyForAll stays inside the bus's own company (TypeORM, without a company
    // id, updated this model's buses in every company).
    const scopeCompanyId = existingBus.companyId;

    const layout = seatLayout === undefined ? undefined : json(seatLayout);
    await this.prisma.$transaction([
      ...(applyForAll
        ? [
            this.prisma.bus.updateMany({
              where: {
                busModelId: existingBus.busModelId,
                companyId: scopeCompanyId,
              },
              data: { seatLayout: layout, busModelId },
            }),
          ]
        : []),
      this.prisma.bus.updateMany({
        where: { id },
        data: { seatLayout: layout, plateNumber, busNumber, busModelId },
      }),
    ]);

    return this.prisma.bus.findMany({ where: { id } });
  }

  async duplicateBus(data: {
    userId: string;
    bus: DuplicateBusDTO;
    companyId: string;
  }): Promise<BusWithModelResponse | null | undefined> {
    const { userId, bus: _bus, companyId } = data;

    if (!userId) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    if (!(await this.userExists(userId))) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    let company: string | null = null;
    if (companyId) {
      company = await this.findCompanyId(companyId);
      if (!company) {
        throw new NotFoundException(`Company not found.`);
      }
    }

    if (!_bus.busId) return undefined;

    // The copy stays in the source's company (F16): a source bus of another
    // company is not found. Without a company (a super admin who sent none) the
    // copy goes to the source's company (it failed in the database before).
    const source = await this.prisma.bus.findFirst({
      where: { id: _bus.busId, ...companyFilter(company) },
    });
    if (!source) {
      throw new NotFoundException(`Source bus not found.`);
    }

    if (
      source.plateNumber === _bus.plateNumber ||
      source.busNumber === _bus.busNumber
    ) {
      throw new BadRequestException(`Duplicate bus number or plate number`);
    }

    const saved = await this.prisma.bus.create({
      data: {
        plateNumber: _bus.plateNumber,
        // Kept as before: the copy takes the source's bus number, not the requested one.
        busNumber: source.busNumber,
        busModelId: source.busModelId,
        seatLayout:
          source.seatLayout === null ? Prisma.DbNull : json(source.seatLayout),
        status: toDbBusStatus(BusStatus.ACTIVE),
        companyId: company ?? source.companyId,
        createdById: userId,
      },
      select: { id: true },
    });

    return this.findBusWithModel(saved.id);
  }

  async createBusModel(_data: CreateBusModelDTO, userId: string) {
    if (!(await this.userExists(userId))) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const existingModel = await this.prisma.busModel.findFirst({
      where: { model: _data.model },
      select: { id: true },
    });
    if (existingModel) {
      throw new ConflictException(`Bus model "${_data.model}" already exists`);
    }

    const values = busModelData(_data);
    return this.prisma.busModel.create({
      data: {
        ...values,
        model: values.model as string,
        manufacturer: values.manufacturer as string,
        yearOfManufacture: values.yearOfManufacture as number,
        totalSeats: values.totalSeats as number,
        createdById: userId,
      },
      include: { createdBy: { select: userPublicSelect } },
    });
  }

  async updateBusModel(
    id: string,
    _data: UpdateBusModelDTO,
    userId: string,
  ): Promise<BusModelRow | null> {
    if (!(await this.userExists(userId))) {
      throw new NotFoundException(`User with ID ${userId} not found`);
    }

    const result = await this.prisma.busModel.updateMany({
      where: { id },
      data: { ...busModelData(_data), updatedById: userId },
    });
    if (result.count === 0) {
      throw new NotFoundException(`Bus model with ID ${id} not found`);
    }

    return this.prisma.busModel.findUnique({ where: { id } });
  }

  async toggleBusModelStatus(
    id: string,
    userId: string,
  ): Promise<BusModelRow | null> {
    if (!(await this.userExists(userId))) {
      throw new NotFoundException(`Invalid user`);
    }

    const busModel = await this.prisma.busModel.findUnique({
      where: { id },
      select: { enabled: true },
    });
    if (!busModel) {
      throw new NotFoundException(`Bus model with ID ${id} not found`);
    }

    const result = await this.prisma.busModel.updateMany({
      where: { id },
      data: { enabled: !busModel.enabled, updatedById: userId },
    });
    if (result.count === 0) {
      throw new NotFoundException(`Bus model with ID ${id} not found`);
    }

    return this.prisma.busModel.findUnique({ where: { id } });
  }

  async toggleBusStatus(
    id: string,
    userId: string,
    status: BusStatus,
    companyId: string | null = null,
  ): Promise<BusRow | null> {
    if (!(await this.userExists(userId))) {
      throw new NotFoundException(`Invalid user`);
    }

    // Scoped to the caller's company (F16).
    const bus = await this.prisma.bus.findFirst({
      where: { id, ...companyFilter(companyId) },
      select: { id: true },
    });
    if (!bus) {
      throw new NotFoundException(`Bus with ID ${id} not found`);
    }

    const result = await this.prisma.bus.updateMany({
      where: { id },
      data: { status: toDbBusStatus(status), updatedById: userId },
    });
    if (result.count === 0) {
      throw new NotFoundException(`Bus with ID ${id} not found`);
    }

    return this.prisma.bus.findUnique({ where: { id } });
  }
}
