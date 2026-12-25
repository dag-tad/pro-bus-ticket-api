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
import { BusModelListQueryDto } from 'src/dto/bus-model-list-query.dto';
import { BusClass } from 'src/enums/bus-class.enum';
import { FuelType } from 'src/enums/fuel-type.enum';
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
  auditActor,
  recordAudit,
  userIdOf,
  type UserRef,
} from 'src/audit/audit-log';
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

/** `GET /bus/model/stats`. Seat figures are null when there is no model. */
export interface BusModelStats {
  totalModels: number;
  enabledModels: number;
  manufacturers: number;
  seats: { average: number | null; min: number | null; max: number | null };
  byClass: Record<BusClass | 'unspecified', number>;
  byFuel: Record<FuelType | 'unspecified', number>;
}

/** One company's buses of a model, for `GET /bus/model/:id/usage`. */
export interface BusModelOperator {
  companyId: string;
  name: string;
  city: string;
  region: string;
  companyStatus: string;
  /** Buses with status `active`. */
  activeBuses: number;
  /** Every bus of the model, in any status. */
  totalBuses: number;
}

/**
 * Which companies run a model, and how many buses. Operators with the most
 * active buses first, then by name.
 */
export interface BusModelUsage {
  activeBuses: number;
  totalBuses: number;
  operators: BusModelOperator[];
}

/**
 * One line of a model's status history (`GET /bus/model/:id/status-history`):
 * a status change or a note from the audit log, or the model's registration
 * (from the model row: registration is not in the audit log).
 */
export interface BusModelStatusHistoryEntry {
  /** The audit entry's id; `created-<model id>` for the registration. */
  id: string;
  action: 'bus_model.created' | 'bus_model.status_changed';
  /** The status after the entry: true Active, false Inactive. */
  enabled: boolean;
  /** The status before; null for the registration. Equal to `enabled` for a note alone. */
  previousEnabled: boolean | null;
  note: string | null;
  at: Date;
  actor: {
    id: string;
    firstName: string;
    lastName: string;
    role: string;
  } | null;
}

/** The most status changes the history returns, newest first. */
const STATUS_HISTORY_LIMIT = 50;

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

/**
 * A layout's seats must match the model's seat count, each seat with its own
 * number: the seat count is what companies sell. Returns the problem, or null.
 */
export function seatLayoutProblem(
  layout: { type: string; seatNumber?: string | null }[][],
  totalSeats: number,
): string | null {
  const numbers = layout
    .flat()
    .filter((cell) => cell.type === 'seat')
    .map((cell) => cell.seatNumber?.trim() ?? '');
  if (numbers.length === 0) return 'The seat layout has no seats';
  if (numbers.some((n) => n === ''))
    return 'Every seat in the layout needs a seat number';
  const repeated = numbers.find((n, i) => numbers.indexOf(n) !== i);
  if (repeated)
    return `Seat number ${repeated} is used more than once in the layout`;
  if (numbers.length !== totalSeats) {
    return `totalSeats is ${totalSeats} but the layout has ${numbers.length} seats`;
  }
  return null;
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
    options: BusModelListQueryDto,
  ): Promise<PaginatedResponse<BusModelWithCreatorRow>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder } = options;
    const orderBy = resolveSort(
      sortBy,
      sortOrder,
      BUS_MODEL_SORT_FIELDS,
      'createdAt',
    );

    // TypeORM searched a `name` column that bus models do not have (every search
    // was a 500); search the model and manufacturer instead, and a whole number
    // up to four digits also matches the year of manufacture.
    const where: Prisma.BusModelWhereInput = {
      ...(search
        ? {
            OR: [
              { model: { contains: search, mode: 'insensitive' } },
              { manufacturer: { contains: search, mode: 'insensitive' } },
              ...(/^\d{1,4}$/.test(search)
                ? [{ yearOfManufacture: Number(search) }]
                : []),
            ],
          }
        : {}),
      ...(options.class
        ? { class: options.class as string as DbBusClass }
        : {}),
      ...(options.fuelType
        ? { fuelType: options.fuelType as string as DbFuelType }
        : {}),
    };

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

  /**
   * The bus models page's summary: every model, enabled or not. A model without
   * a class or fuel type counts under `unspecified`; manufacturers are counted
   * once whatever their letter case or surrounding spaces.
   */
  async busModelStats(): Promise<BusModelStats> {
    const [totals, byClass, byFuel] = await this.prisma.$transaction([
      this.prisma.$queryRaw<
        {
          total: number;
          enabled: number;
          manufacturers: number;
          average: number | null;
          min: number | null;
          max: number | null;
        }[]
      >`
        SELECT count(*)::int AS total,
               count(*) FILTER (WHERE enabled)::int AS enabled,
               count(DISTINCT lower(btrim(manufacturer)))::int AS manufacturers,
               round(avg("totalSeats"))::int AS average,
               min("totalSeats")::int AS min,
               max("totalSeats")::int AS max
        FROM bus_models`,
      this.prisma.busModel.groupBy({
        by: ['class'],
        orderBy: { class: 'asc' },
        _count: { _all: true },
      }),
      this.prisma.busModel.groupBy({
        by: ['fuelType'],
        orderBy: { fuelType: 'asc' },
        _count: { _all: true },
      }),
    ]);

    const classes = Object.fromEntries([
      ...Object.values(BusClass).map((value) => [value, 0]),
      ['unspecified', 0],
    ]) as BusModelStats['byClass'];
    for (const row of byClass) {
      classes[row.class ?? 'unspecified'] = (
        row._count as { _all: number }
      )._all;
    }
    const fuels = Object.fromEntries([
      ...Object.values(FuelType).map((value) => [value, 0]),
      ['unspecified', 0],
    ]) as BusModelStats['byFuel'];
    for (const row of byFuel) {
      fuels[row.fuelType ?? 'unspecified'] = (
        row._count as { _all: number }
      )._all;
    }

    const { total, enabled, manufacturers, average, min, max } = totals[0];
    return {
      totalModels: total,
      enabledModels: enabled,
      manufacturers,
      seats: { average, min, max },
      byClass: classes,
      byFuel: fuels,
    };
  }

  async getBusModelById(id: string): Promise<BusModelRow | null> {
    return this.prisma.busModel.findUnique({ where: { id } });
  }

  /** The buses of one model by company and status; null when the model does not exist. */
  async busModelUsage(id: string): Promise<BusModelUsage | null> {
    const model = await this.prisma.busModel.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!model) return null;

    const groups = await this.prisma.bus.groupBy({
      by: ['companyId', 'status'],
      where: { busModelId: id },
      orderBy: { companyId: 'asc' },
      _count: { _all: true },
    });
    const companies = await this.prisma.transportCompany.findMany({
      where: { id: { in: [...new Set(groups.map((g) => g.companyId))] } },
      select: { id: true, name: true, city: true, region: true, status: true },
    });

    const byCompany = new Map<string, BusModelOperator>(
      companies.map((c) => [
        c.id,
        {
          companyId: c.id,
          name: c.name,
          city: c.city,
          region: c.region,
          companyStatus: c.status,
          activeBuses: 0,
          totalBuses: 0,
        },
      ]),
    );
    for (const group of groups) {
      const operator = byCompany.get(group.companyId);
      if (!operator) continue;
      const n = (group._count as { _all: number })._all;
      operator.totalBuses += n;
      if (group.status === DbBusStatus.active) operator.activeBuses += n;
    }

    const operators = [...byCompany.values()].sort(
      (a, b) => b.activeBuses - a.activeBuses || a.name.localeCompare(b.name),
    );
    return {
      activeBuses: operators.reduce((n, o) => n + o.activeBuses, 0),
      totalBuses: operators.reduce((n, o) => n + o.totalBuses, 0),
      operators,
    };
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

    await this.assertModelTakesNewBuses(_bus.busModelId);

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

    // Moving buses to another model adds buses to it; staying on an inactive one is fine.
    if (busModelId && busModelId !== existingBus.busModelId) {
      await this.assertModelTakesNewBuses(busModelId);
    }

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

    await this.assertModelTakesNewBuses(source.busModelId);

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

    // The DTO requires a layout; a call without one (service tests) has nothing to compare.
    if (Array.isArray(_data.seatLayout)) {
      const layoutProblem = seatLayoutProblem(
        _data.seatLayout,
        _data.totalSeats,
      );
      if (layoutProblem) throw new BadRequestException(layoutProblem);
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
    const current = await this.prisma.busModel.findUnique({
      where: { id },
      select: { seatLayout: true, totalSeats: true },
    });
    if (!current) {
      throw new NotFoundException(`Bus model with ID ${id} not found`);
    }

    // A new layout or seat count is checked against the other, sent or stored, so
    // the two cannot drift apart by changing only one. A stored layout that is not
    // rows of cells (older rows) is not checked when only the seat count changes.
    if (_data.seatLayout !== undefined || _data.totalSeats !== undefined) {
      const layout = _data.seatLayout ?? current.seatLayout;
      const seats = _data.totalSeats ?? current.totalSeats;
      if (Array.isArray(layout) && layout.every(Array.isArray)) {
        const layoutProblem = seatLayoutProblem(
          layout as { type: string; seatNumber?: string | null }[][],
          seats,
        );
        if (layoutProblem) throw new BadRequestException(layoutProblem);
      }
    }

    // Model names are unique on create; a rename must not take another model's name.
    if (_data.model !== undefined) {
      const sameName = await this.prisma.busModel.findFirst({
        where: { model: _data.model, id: { not: id } },
        select: { id: true },
      });
      if (sameName) {
        throw new ConflictException(
          `Bus model "${_data.model}" already exists`,
        );
      }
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

  /**
   * The older toggle endpoint: flips Active / Inactive. Recorded in the status
   * history like a change from the Manage Model page.
   */
  async toggleBusModelStatus(
    id: string,
    actor: UserRef,
  ): Promise<BusModelRow | null> {
    return this.changeBusModelStatus(id, actor, (current) => !current);
  }

  /**
   * Decisions 2026-12-25: a super admin sets a model Active or Inactive, with
   * an optional reason / audit note kept in the audit log. An inactive model
   * takes no new buses (see `assertModelTakesNewBuses`); existing buses, trips
   * and bookings are unchanged. The same status again records the note alone,
   * and without a note it is refused, so the history has no empty entries.
   */
  async setBusModelStatus(
    id: string,
    enabled: boolean,
    actor: UserRef,
    note?: string,
  ): Promise<BusModelRow | null> {
    return this.changeBusModelStatus(id, actor, () => enabled, note);
  }

  private async changeBusModelStatus(
    id: string,
    actor: UserRef,
    next: (current: boolean) => boolean,
    note?: string,
  ): Promise<BusModelRow | null> {
    const userId = userIdOf(actor);
    if (!(await this.userExists(userId))) {
      throw new NotFoundException(`Invalid user`);
    }
    const reason = note?.trim() || undefined;

    await this.prisma.$transaction(async (tx) => {
      // Locked, so the recorded previous status is the one this change replaced.
      const [row] = await tx.$queryRaw<{ enabled: boolean }[]>`
        SELECT enabled FROM bus_models WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) {
        throw new NotFoundException(`Bus model with ID ${id} not found`);
      }
      const enabled = next(row.enabled);
      if (enabled === row.enabled && !reason) {
        throw new ConflictException(
          `The bus model is already ${enabled ? 'Active' : 'Inactive'}.`,
        );
      }
      if (enabled !== row.enabled) {
        await tx.busModel.update({
          where: { id },
          data: { enabled, updatedById: userId },
        });
      }
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'bus_model.status_changed',
        entityType: 'bus_model',
        entityId: id,
        details: { enabled, previousEnabled: row.enabled, note: reason },
      });
    });

    return this.prisma.busModel.findUnique({ where: { id } });
  }

  /**
   * The Manage Model page's history, newest first: up to 50 status changes and
   * notes from the audit log, then the model's registration. Changes made
   * before 2026-12-25 were not recorded.
   */
  async busModelStatusHistory(
    id: string,
  ): Promise<BusModelStatusHistoryEntry[]> {
    const model = await this.prisma.busModel.findUnique({
      where: { id },
      select: { createdAt: true, createdById: true },
    });
    if (!model) {
      throw new NotFoundException(`Bus model with ID ${id} not found`);
    }

    const entries = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'bus_model',
        entityId: id,
        action: 'bus_model.status_changed',
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: STATUS_HISTORY_LIMIT,
      select: { id: true, actorId: true, createdAt: true, details: true },
    });

    const actorIds = [
      ...new Set([
        model.createdById,
        ...entries.flatMap((e) => (e.actorId ? [e.actorId] : [])),
      ]),
    ];
    const actors = await this.prisma.user.findMany({
      where: { id: { in: actorIds } },
      select: { id: true, firstName: true, lastName: true, role: true },
    });
    const actorById = new Map(actors.map((a) => [a.id, a]));
    const actorOf = (actorId: string | null) => {
      const a = actorId ? actorById.get(actorId) : undefined;
      return a
        ? {
            id: a.id,
            firstName: a.firstName,
            lastName: a.lastName,
            role: a.role,
          }
        : null;
    };

    const changes: BusModelStatusHistoryEntry[] = entries.map((entry) => {
      const details = (
        entry.details && typeof entry.details === 'object' ? entry.details : {}
      ) as Record<string, unknown>;
      const enabled = details.enabled === true;
      return {
        id: entry.id,
        action: 'bus_model.status_changed',
        enabled,
        previousEnabled:
          typeof details.previousEnabled === 'boolean'
            ? details.previousEnabled
            : null,
        note: typeof details.note === 'string' ? details.note : null,
        at: entry.createdAt,
        actor: actorOf(entry.actorId),
      };
    });

    return [
      ...changes,
      {
        id: `created-${id}`,
        action: 'bus_model.created',
        // A new model is enabled (the column's default).
        enabled: true,
        previousEnabled: null,
        note: null,
        at: model.createdAt,
        actor: actorOf(model.createdById),
      },
    ];
  }

  /**
   * Decisions 2026-12-25: no new bus on an inactive model (registering,
   * duplicating, or moving a bus to it). Buses already on it are unchanged.
   */
  private async assertModelTakesNewBuses(busModelId: string): Promise<void> {
    const model = await this.prisma.busModel.findUnique({
      where: { id: busModelId },
      select: { model: true, enabled: true },
    });
    if (!model) {
      throw new NotFoundException('Bus model not found.');
    }
    if (!model.enabled) {
      throw new BadRequestException(
        `Bus model "${model.model}" is inactive: new buses cannot be registered on it.`,
      );
    }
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
