import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { auditActor, recordAudit, type UserRef } from 'src/audit/audit-log';
import { CreateTerminalDTO } from 'src/dto/create-terminal.dto';
import { TerminalListQueryDto } from 'src/dto/terminal-list-query.dto';
import { UpdateTerminalDTO } from 'src/dto/update-terminal.dto';
import { REGION } from 'src/enums/region.enum';
import { regionToPrisma } from 'src/prisma/region';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  CityResponse,
  citySelect,
  terminalSelect,
  toCityResponse,
} from 'src/prisma/selects';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';

const TERMINAL_SORT_FIELDS = [
  'id',
  'name',
  'phone',
  'email',
  'description',
  'isActive',
  'createdAt',
  'updatedAt',
] as const;

const terminalWithCitySelect = {
  ...terminalSelect,
  city: { select: citySelect },
} satisfies Prisma.TerminalSelect;

/** What an edit can change, compared before and after for the audit log. */
const editableSelect = {
  ...terminalSelect,
  cityId: true,
} satisfies Prisma.TerminalSelect;

type TerminalRow = Prisma.TerminalGetPayload<{ select: typeof terminalSelect }>;
type TerminalWithCityRow = Prisma.TerminalGetPayload<{
  select: typeof terminalWithCitySelect;
}>;
export type TerminalResponse = TerminalRow & { city?: CityResponse | null };

export type TerminalStats = {
  totalTerminals: number;
  activeTerminals: number;
  /** Cities with at least one terminal. */
  citiesCovered: number;
  /** Regions of those cities. */
  regionsCovered: number;
  gpsMapped: number;
  /** A phone or an email on file. */
  withContact: number;
};

/** The status history's length, as on the bus model and company pages. */
const STATUS_HISTORY_LIMIT = 50;
/** The operators card counts departures from now to this many hours ahead. */
export const DEPARTURE_WINDOW_HOURS = 24;

type HistoryActor = {
  id: string;
  firstName: string;
  lastName: string;
  role: string;
};

export type TerminalStatusHistoryEntry = {
  id: string;
  action: 'terminal.created' | 'terminal.status_changed';
  isActive: boolean;
  previousIsActive: boolean | null;
  note: string | null;
  at: Date;
  actor: HistoryActor | null;
};

export type TerminalOperator = {
  companyId: string;
  name: string;
  /** "Addis Ababa → Bahir Dar" for each active route, in name order. */
  corridors: string[];
  activeRoutes: number;
  /** Scheduled, on-time or delayed trips leaving the terminal in the window. */
  upcomingDepartures: number;
};

export type TerminalOperators = {
  windowHours: number;
  upcomingDepartures: number;
  operators: TerminalOperator[];
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** A JSON member as text, so "9.0" (create) and 9 (update) compare equal. */
function jsonText(value: unknown): string | null {
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string' || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && /^-?[0-9]+([.][0-9]+)?$/.test(value.trim())
    ? String(n)
    : value.trim();
}

/** The fields an edit can change, as comparable text. */
function editableFields(row: {
  name: string;
  cityId: string | null;
  phone: string | null;
  email: string | null;
  description: string | null;
  address: unknown;
  coordinates: unknown;
}): Record<string, string | null> {
  const address = asRecord(row.address);
  const coordinates = asRecord(row.coordinates);
  return {
    name: row.name,
    cityId: row.cityId,
    phone: row.phone,
    email: row.email,
    description: row.description,
    subCity: jsonText(address.subCity),
    woreda: jsonText(address.woreda),
    latitude: jsonText(coordinates.lat),
    longitude: jsonText(coordinates.lng),
  };
}

function toTerminalResponse(row: TerminalWithCityRow): TerminalResponse {
  return { ...row, city: row.city ? toCityResponse(row.city) : null };
}

/** JSON column value without undefined members (what JSON.stringify stored before). */
function jsonValue(value: Record<string, unknown>): Prisma.InputJsonObject {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonObject;
}

@Injectable()
export class TerminalsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One page of terminals. The search matches the name, phone, email, sub city,
   * woreda, city name or region name (any letter case); the filters narrow by
   * region (the city's), city and status.
   */
  async findAllTerminals(
    options: TerminalListQueryDto,
  ): Promise<PaginatedResponse<TerminalResponse>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder } = options;
    const { region, cityId, status } = options;

    const term = search?.trim();
    const and: Prisma.TerminalWhereInput[] = [];
    if (region) and.push({ city: { region: regionToPrisma(region) } });
    if (cityId) and.push({ cityId });
    if (status) and.push({ isActive: status === 'active' });
    if (term) {
      // Prisma's `contains` is a LIKE that does not escape % and _: escaped
      // here (backslash is PostgreSQL's LIKE escape), so they match as text.
      const escaped = term.replace(/[\\%_]/g, (c) => `\\${c}`);
      const contains = { contains: escaped, mode: 'insensitive' as const };
      const regionsMatching = Object.values(REGION).filter((r) =>
        r.toLowerCase().includes(term.toLowerCase()),
      );
      // The address is a JSON column: its sub city and woreda are matched in SQL.
      const pattern = `%${escaped}%`;
      const inAddress = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM terminals
        WHERE address->>'subCity' ILIKE ${pattern}
           OR address->>'woreda' ILIKE ${pattern}`;
      and.push({
        OR: [
          { name: contains },
          { phone: contains },
          { email: contains },
          { city: { cityName: contains } },
          ...(regionsMatching.length > 0
            ? [
                {
                  city: { region: { in: regionsMatching.map(regionToPrisma) } },
                },
              ]
            : []),
          ...(inAddress.length > 0
            ? [{ id: { in: inAddress.map((row) => row.id) } }]
            : []),
        ],
      });
    }
    const where: Prisma.TerminalWhereInput = and.length > 0 ? { AND: and } : {};

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.terminal.findMany({
        where,
        select: terminalWithCitySelect,
        orderBy: resolveSort(
          sortBy,
          sortOrder,
          TERMINAL_SORT_FIELDS,
          'createdAt',
        ),
        ...toSkipTake(page, limit),
      }),
      this.prisma.terminal.count({ where }),
    ]);

    return buildPaginatedResponse(
      rows.map(toTerminalResponse),
      totalItems,
      page,
      limit,
    );
  }

  /**
   * The terminals page's summary. GPS mapped: latitude and longitude are both
   * numbers (create stores them as sent, text). Contact: a phone or an email
   * that is not blank; nothing checks that it works.
   */
  async terminalStats(): Promise<TerminalStats> {
    const [row] = await this.prisma.$queryRaw<
      {
        total: number;
        active: number;
        cities: number;
        regions: number;
        gps: number;
        contact: number;
      }[]
    >`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE t."isActive")::int AS active,
             count(DISTINCT t."cityId")::int AS cities,
             count(DISTINCT c.region)::int AS regions,
             count(*) FILTER (WHERE
               btrim(t.coordinates->>'lat') ~ '^-?[0-9]+([.][0-9]+)?$'
               AND btrim(t.coordinates->>'lng') ~ '^-?[0-9]+([.][0-9]+)?$')::int AS gps,
             count(*) FILTER (WHERE nullif(btrim(t.phone), '') IS NOT NULL
               OR nullif(btrim(t.email), '') IS NOT NULL)::int AS contact
      FROM terminals t
      LEFT JOIN cities c ON c.id = t."cityId"`;

    return {
      totalTerminals: row.total,
      activeTerminals: row.active,
      citiesCovered: row.cities,
      regionsCovered: row.regions,
      gpsMapped: row.gps,
      withContact: row.contact,
    };
  }

  async getTerminalsByCityId(cityId: string): Promise<TerminalResponse[]> {
    const rows = await this.prisma.terminal.findMany({
      where: { cityId, isActive: true },
      select: terminalWithCitySelect,
    });
    return rows.map(toTerminalResponse);
  }

  async getTerminalById(id: string): Promise<TerminalResponse | null> {
    const row = await this.prisma.terminal.findUnique({
      where: { id },
      select: terminalWithCitySelect,
    });
    return row ? toTerminalResponse(row) : null;
  }

  async create(terminal: CreateTerminalDTO, actor?: UserRef) {
    // The TypeORM version had a duplicate-name check that could never fire (it
    // tested an un-awaited promise). Behaviour kept: no duplicate check here.
    const isActive = terminal.isActive ?? true;
    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.terminal.create({
        data: {
          name: terminal.name,
          cityId: terminal.cityId,
          address: jsonValue({
            subCity: terminal.subCity,
            woreda: terminal.woreda,
          }),
          coordinates: jsonValue({
            lat: terminal.latitude,
            lng: terminal.longitude,
          }),
          description: terminal.description,
          phone: terminal.phone,
          email: terminal.email,
          isActive,
        },
        select: terminalSelect,
      });
      // Who created it and with which status: the start of its status history.
      await recordAudit(tx, {
        actor: auditActor(actor ?? null),
        action: 'terminal.created',
        entityType: 'terminal',
        entityId: row.id,
        details: { isActive },
      });
      return row;
    });

    // TypeORM returned the saved object, whose city was only `{ id }`.
    return { ...created, city: { id: terminal.cityId } };
  }

  async update(id: string, terminal: UpdateTerminalDTO, actor?: UserRef) {
    // Same rule as before: the name may not be used by another terminal whose
    // city is set and differs from the requested city (case-insensitive).
    const duplicate = await this.prisma.terminal.findFirst({
      where: {
        name: { equals: terminal.name, mode: 'insensitive' },
        id: { not: id },
        AND: [{ cityId: { not: terminal.cityId } }, { cityId: { not: null } }],
      },
      select: { id: true },
    });

    if (duplicate !== null) {
      throw new BadRequestException(
        `Terminal name "${terminal.name}" in the city already exists`,
      );
    }

    // updateMany: an unknown id updates nothing and returns [] (as before).
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.terminal.findUnique({
        where: { id },
        select: editableSelect,
      });
      await tx.terminal.updateMany({
        where: { id },
        data: {
          name: terminal.name,
          cityId: terminal.cityId,
          phone: terminal.phone,
          email: terminal.email,
          description: terminal.description,
          address: jsonValue({
            subCity: terminal.subCity,
            woreda: terminal.woreda,
          }),
          coordinates: jsonValue({
            lat: terminal.latitude ? Number(terminal.latitude) : undefined,
            lng: terminal.longitude ? Number(terminal.longitude) : undefined,
          }),
        },
      });
      if (!before) return;
      const after = await tx.terminal.findUniqueOrThrow({
        where: { id },
        select: editableSelect,
      });
      const was = editableFields(before);
      const now = editableFields(after);
      // Field names only: the audit log keeps no names, phones or emails.
      const fields = Object.keys(now).filter((key) => now[key] !== was[key]);
      if (fields.length === 0) return;
      await recordAudit(tx, {
        actor: auditActor(actor ?? null),
        action: 'terminal.updated',
        entityType: 'terminal',
        entityId: id,
        details: { fields },
      });
    });

    return await this.prisma.terminal.findMany({
      where: { id },
      select: terminalSelect,
    });
  }

  async toggleTerminalStatus(id: string) {
    const terminal = await this.prisma.terminal.findUnique({
      where: { id },
      select: { isActive: true },
    });

    if (!terminal) {
      throw new NotFoundException(`Terminal with ID ${id} not found`);
    }

    const result = await this.prisma.terminal.updateMany({
      where: { id },
      data: { isActive: !terminal.isActive },
    });

    if (result.count === 0) {
      throw new NotFoundException(`Update failed. Please try again.`);
    }

    return await this.prisma.terminal.findUnique({
      where: { id },
      select: terminalSelect,
    });
  }

  /**
   * The manage terminal page: sets the terminal Active or Inactive, with an
   * optional reason / audit note. The same status with a note records the note
   * alone; the same status without one is a 409.
   */
  async changeTerminalStatus(
    id: string,
    actor: UserRef,
    isActive: boolean,
    note?: string,
  ): Promise<TerminalResponse> {
    const reason = note?.trim() || undefined;
    await this.prisma.$transaction(async (tx) => {
      // Locked, so the recorded previous status is the one this change replaced.
      const [row] = await tx.$queryRaw<{ isActive: boolean }[]>`
        SELECT "isActive" FROM terminals WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) {
        throw new NotFoundException(`Terminal with ID ${id} not found`);
      }
      if (isActive === row.isActive && !reason) {
        throw new ConflictException(
          `The terminal is already ${isActive ? 'Active' : 'Inactive'}.`,
        );
      }
      if (isActive !== row.isActive) {
        await tx.terminal.update({ where: { id }, data: { isActive } });
      }
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'terminal.status_changed',
        entityType: 'terminal',
        entityId: id,
        details: { isActive, previousIsActive: row.isActive, note: reason },
      });
    });
    const saved = await this.getTerminalById(id);
    if (!saved) throw new NotFoundException(`Terminal with ID ${id} not found`);
    return saved;
  }

  /**
   * The manage page's history, newest first: up to 50 status changes and notes
   * from the audit log, then the terminal's creation. Terminals created before
   * the manage page have no creation entry: theirs is made from createdAt, with
   * no actor, and changes made with the old toggle were not recorded.
   */
  async terminalStatusHistory(
    id: string,
  ): Promise<TerminalStatusHistoryEntry[]> {
    const terminal = await this.prisma.terminal.findUnique({
      where: { id },
      select: { createdAt: true, isActive: true },
    });
    if (!terminal) {
      throw new NotFoundException(`Terminal with ID ${id} not found`);
    }

    const select = {
      id: true,
      actorId: true,
      createdAt: true,
      details: true,
    } as const;
    const [changes, created] = await Promise.all([
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'terminal',
          entityId: id,
          action: 'terminal.status_changed',
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: STATUS_HISTORY_LIMIT,
        select,
      }),
      this.prisma.auditLog.findFirst({
        where: {
          entityType: 'terminal',
          entityId: id,
          action: 'terminal.created',
        },
        select,
      }),
    ]);

    const actorIds = [
      ...new Set(
        [...changes, ...(created ? [created] : [])].flatMap((e) =>
          e.actorId ? [e.actorId] : [],
        ),
      ),
    ];
    const actors =
      actorIds.length > 0
        ? await this.prisma.user.findMany({
            where: { id: { in: actorIds } },
            select: { id: true, firstName: true, lastName: true, role: true },
          })
        : [];
    const actorById = new Map(actors.map((a) => [a.id, a]));
    const actorOf = (actorId: string | null): HistoryActor | null => {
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

    const entries: TerminalStatusHistoryEntry[] = changes.map((entry) => {
      const details = asRecord(entry.details);
      return {
        id: entry.id,
        action: 'terminal.status_changed',
        isActive: details.isActive === true,
        previousIsActive:
          typeof details.previousIsActive === 'boolean'
            ? details.previousIsActive
            : null,
        note: typeof details.note === 'string' ? details.note : null,
        at: entry.createdAt,
        actor: actorOf(entry.actorId),
      };
    });

    // The starting status: as recorded, else the one the oldest change replaced.
    const oldest = entries.at(-1);
    const createdDetails = asRecord(created?.details);
    const startedActive =
      typeof createdDetails.isActive === 'boolean'
        ? createdDetails.isActive
        : (oldest?.previousIsActive ?? terminal.isActive);
    return [
      ...entries,
      {
        id: `created-${id}`,
        action: 'terminal.created',
        isActive: startedActive,
        previousIsActive: null,
        note: null,
        at: created?.createdAt ?? terminal.createdAt,
        actor: created ? actorOf(created.actorId) : null,
      },
    ];
  }

  /**
   * The companies boarding at a terminal: those with an active route from or
   * to it, or a trip leaving it in the next 24 hours, most departures first.
   */
  async terminalOperators(
    id: string,
    now: Date = new Date(),
  ): Promise<TerminalOperators> {
    const terminal = await this.prisma.terminal.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!terminal) {
      throw new NotFoundException(`Terminal with ID ${id} not found`);
    }
    const until = new Date(now.getTime() + DEPARTURE_WINDOW_HOURS * 3600_000);

    const [routes, departures] = await Promise.all([
      this.prisma.route.findMany({
        where: {
          isActive: true,
          OR: [{ originTerminalId: id }, { destinationTerminalId: id }],
        },
        select: {
          companyId: true,
          company: { select: { name: true } },
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
        },
      }),
      this.prisma.trip.groupBy({
        by: ['companyId'],
        where: {
          originTerminalId: id,
          departureTime: { gte: now, lt: until },
          status: { in: ['scheduled', 'on_time', 'delayed'] },
          cancelledAt: null,
        },
        _count: { _all: true },
      }),
    ]);

    const byCompany = new Map<string, TerminalOperator>();
    const operatorFor = (companyId: string, name: string) => {
      let operator = byCompany.get(companyId);
      if (!operator) {
        operator = {
          companyId,
          name,
          corridors: [],
          activeRoutes: 0,
          upcomingDepartures: 0,
        };
        byCompany.set(companyId, operator);
      }
      return operator;
    };
    for (const route of routes) {
      const operator = operatorFor(route.companyId, route.company.name);
      operator.activeRoutes += 1;
      const corridor = `${route.originCity.cityName} → ${route.destinationCity.cityName}`;
      if (!operator.corridors.includes(corridor)) {
        operator.corridors.push(corridor);
      }
    }
    // A company with departures but no active route here still boards here.
    const missing = departures
      .map((d) => d.companyId)
      .filter((companyId) => !byCompany.has(companyId));
    if (missing.length > 0) {
      const companies = await this.prisma.transportCompany.findMany({
        where: { id: { in: missing } },
        select: { id: true, name: true },
      });
      for (const company of companies) operatorFor(company.id, company.name);
    }
    let upcomingDepartures = 0;
    for (const d of departures) {
      const operator = byCompany.get(d.companyId);
      if (operator) operator.upcomingDepartures = d._count._all;
      upcomingDepartures += d._count._all;
    }

    const operators = [...byCompany.values()];
    for (const operator of operators) operator.corridors.sort();
    operators.sort(
      (a, b) =>
        b.upcomingDepartures - a.upcomingDepartures ||
        a.name.localeCompare(b.name),
    );
    return {
      windowHours: DEPARTURE_WINDOW_HOURS,
      upcomingDepartures,
      operators,
    };
  }
}
