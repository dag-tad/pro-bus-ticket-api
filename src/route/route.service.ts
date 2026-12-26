import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CreateRouteDto } from 'src/dto/create-route.dto';
import { RouteListQueryDto } from 'src/dto/route-list-query.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';
import { companyFilter } from 'src/common/company-scope';
import { formatDecimal } from 'src/prisma/decimal';
import { regionFromPrisma } from 'src/prisma/region';
import {
  auditActor,
  recordAudit,
  userIdOf,
  type UserRef,
} from 'src/audit/audit-log';

export class RouteResponseDTO {
  id: string;
  originCity: {
    id: string;
    region: string;
    cityName: string;
  };
  originTerminal: {
    id: string;
    name: string;
    latitude: number;
    longitude: number;
  };
  destinationTerminal: {
    id: string;
    name: string;
    latitude: number;
    longitude: number;
  };
  destinationCity: {
    id: string;
    region: string;
    cityName: string;
  };
  description: string | null;
  distance: number;
  /** Decimal as a string with two places, e.g. "350.50". */
  price: string;
  stops: {
    cityId?: string;
    distanceFromOrigin?: number;
    cityName?: string;
  }[];
  isActive: boolean;
  estimatedDurationMinutes: number;
  createdBy: {
    id: string;
    firstName?: string;
    lastName?: string;
    email?: string | null;
    phone?: string;
    profilePictureUrl?: string | null;
  };
  updatedBy?: {
    id?: string;
    firstName?: string;
    lastName?: string;
    email?: string | null;
    phone?: string;
    profilePictureUrl?: string | null;
  };
  createdAt: Date;
  updatedAt: Date;
}

/** Shape of the `stops` JSON column. */
type RouteStop = {
  cityId?: string;
  cityName?: string;
  stopOrder?: number;
  distanceFromOrigin?: number;
};

type Coordinates = { lat: number; lng: number } | null;

const ROUTE_SORT_FIELDS = [
  'id',
  'companyId',
  'originCityId',
  'originTerminalId',
  'destinationCityId',
  'destinationTerminalId',
  'description',
  'distance',
  'price',
  'isActive',
  'estimatedDurationMinutes',
  'createdById',
  'updatedById',
  'createdAt',
  'updatedAt',
] as const;

const routeUserSelect = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  profilePictureUrl: true,
} satisfies Prisma.UserSelect;

const routeCitySelect = {
  id: true,
  region: true,
  cityName: true,
} satisfies Prisma.CitySelect;

const routeTerminalSelect = {
  id: true,
  name: true,
  coordinates: true,
} satisfies Prisma.TerminalSelect;

const routeDetailInclude = {
  originCity: { select: routeCitySelect },
  destinationCity: { select: routeCitySelect },
  originTerminal: { select: routeTerminalSelect },
  destinationTerminal: { select: routeTerminalSelect },
  createdBy: { select: routeUserSelect },
  updatedBy: { select: routeUserSelect },
} satisfies Prisma.RouteInclude;

type RouteDetailRow = Prisma.RouteGetPayload<{
  include: typeof routeDetailInclude;
}>;
type RouteRow = Prisma.RouteGetPayload<object>;
export type RouteRecord = Omit<RouteRow, 'price'> & { price: string };

/** JSON column input: plain data (request DTOs are class-transformer instances). */
const json = (value: unknown) =>
  JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

function toRouteRecord(route: RouteRow): RouteRecord {
  return { ...route, price: formatDecimal(route.price) };
}

function stopsOf(route: { stops: Prisma.JsonValue }): RouteStop[] {
  // TypeORM failed with a 500 on a route without stops; it is an empty list now.
  return (route.stops as RouteStop[] | null) ?? [];
}

function terminalResponse(terminal: RouteDetailRow['originTerminal']) {
  // TypeORM failed with a 500 on a terminal without coordinates.
  const coordinates = terminal.coordinates as Coordinates;
  return {
    id: terminal.id,
    name: terminal.name,
    latitude: coordinates?.lat as number,
    longitude: coordinates?.lng as number,
  };
}

function cityResponse(id: string, city: RouteDetailRow['originCity']) {
  return { id, region: regionFromPrisma(city.region), cityName: city.cityName };
}

function updatedByResponse(user: RouteDetailRow['updatedBy']) {
  // An object of undefined fields when nobody updated the route, as before.
  return {
    id: user?.id,
    firstName: user?.firstName,
    lastName: user?.lastName,
    email: user?.email,
    phone: user?.phone,
    profilePictureUrl: user?.profilePictureUrl,
  };
}

/** `GET /routes/stats`: the routes page's summary cards. */
export interface RouteStats {
  total: number;
  active: number;
  inactive: number;
  /** Mean fare over all the routes, "955.00"; null without routes. */
  averageFare: string | null;
  /** Mean distance in km, rounded; null without routes. */
  averageDistance: number | null;
}

/** `GET /routes/:id/operations`: the route's trips, for its detail and manage pages. */
export interface RouteOperations {
  /** Scheduled, on-time or delayed trips departing from now on. */
  upcomingTrips: number;
  /** Of those, the ones departing in the next 7 days. */
  tripsNext7Days: number;
  /** Distinct buses on the upcoming trips. */
  assignedBuses: number;
  /**
   * Booked seats over the seats of the trips that departed in the last 30
   * days (cancelled trips left out), as a whole percentage; null without such trips.
   */
  averageOccupancy: number | null;
  /** How many trips the occupancy is taken over. */
  occupancyTrips: number;
}

export interface RouteStatusHistoryEntry {
  /** The audit entry's id; `created-<route id>` for a route without a registration entry. */
  id: string;
  action: 'route.created' | 'route.status_changed';
  isActive: boolean;
  /** Null for the registration. Equal to `isActive` for a note alone. */
  previousIsActive: boolean | null;
  note: string | null;
  at: Date;
  actor: {
    id: string;
    firstName: string;
    lastName: string;
    role: string;
  } | null;
}

const STATUS_HISTORY_LIMIT = 50;
const OPEN_TRIP_STATUSES = ['scheduled', 'on_time', 'delayed'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/** `%`, `_` and `\` taken literally in an ILIKE pattern. */
const likeEscaped = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

const asBoolean = (value: unknown): boolean | null =>
  typeof value === 'boolean' ? value : null;

/**
 * Decision 2026-12-26 (as for buses): only an active route takes a new trip.
 * Trips already scheduled on a route that is later deactivated are unchanged.
 */
export function assertRouteTakesNewTrips(route: { isActive: boolean }): void {
  if (!route.isActive) {
    throw new BadRequestException(
      'This route is inactive: only an active route can take a new trip.',
    );
  }
}

@Injectable()
export class RouteService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * `companyId` is the caller's scope (F16): null for a super admin (every
   * company), the own company for company staff. The same holds for the count,
   * the detail, update and status below.
   */
  async getRoutes(
    options: RouteListQueryDto,
    companyId: string | null = null,
  ): Promise<PaginatedResponse<RouteResponseDTO>> {
    const { page = 1, limit = 10, sortBy, sortOrder } = options;
    const search = options.search?.trim();
    const orderBy = resolveSort(
      sortBy,
      sortOrder,
      ROUTE_SORT_FIELDS,
      'createdAt',
    );

    const filters: Prisma.RouteWhereInput[] = [companyFilter(companyId)];
    if (options.status) {
      filters.push({ isActive: options.status === 'active' });
    }
    if (search) {
      // TypeORM searched a city `name` column that does not exist (every search
      // was a 500). The cities, terminals, description and stops are searched.
      const contains = { contains: search, mode: 'insensitive' as const };
      const stopMatches = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM routes
        WHERE stops::text ILIKE ${`%${likeEscaped(search)}%`}`;
      filters.push({
        OR: [
          { originCity: { cityName: contains } },
          { destinationCity: { cityName: contains } },
          { originTerminal: { name: contains } },
          { destinationTerminal: { name: contains } },
          { description: contains },
          ...(stopMatches.length
            ? [{ id: { in: stopMatches.map((r) => r.id) } }]
            : []),
        ],
      });
    }
    const where: Prisma.RouteWhereInput = { AND: filters };

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.route.findMany({
        where,
        include: routeDetailInclude,
        orderBy,
        ...toSkipTake(page, limit),
      }),
      this.prisma.route.count({ where }),
    ]);

    const data: RouteResponseDTO[] = rows.map((d) => ({
      id: d.id,
      originCity: cityResponse(d.originCityId, d.originCity),
      originTerminal: terminalResponse(d.originTerminal),
      destinationTerminal: terminalResponse(d.destinationTerminal),
      destinationCity: cityResponse(d.destinationCityId, d.destinationCity),
      description: d.description,
      distance: d.distance,
      price: formatDecimal(d.price),
      stops: stopsOf(d).map((stop) => ({
        cityId: stop.cityId,
        cityName: stop.cityName,
        distanceFromOrigin: stop.distanceFromOrigin,
      })),
      isActive: d.isActive,
      estimatedDurationMinutes: d.estimatedDurationMinutes,
      createdBy: {
        // Kept as before: the list returns this literal text, not the user id
        // (getRouteDetail returns the real id).
        id: 'd.createdBy.id',
        firstName: d.createdBy?.firstName,
        lastName: d.createdBy?.lastName,
        email: d.createdBy?.email,
        phone: d.createdBy?.phone,
        profilePictureUrl: d.createdBy?.profilePictureUrl,
      },
      updatedBy: updatedByResponse(d.updatedBy),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    }));

    return buildPaginatedResponse(data, totalItems, page, limit);
  }

  async countRoutes(companyId: string | null = null): Promise<number> {
    return this.prisma.route.count({
      where: { isActive: true, ...companyFilter(companyId) },
    });
  }

  async routeStats(companyId: string | null = null): Promise<RouteStats> {
    const where = companyFilter(companyId);
    const [total, active, averages] = await this.prisma.$transaction([
      this.prisma.route.count({ where }),
      this.prisma.route.count({ where: { ...where, isActive: true } }),
      this.prisma.route.aggregate({
        where,
        _avg: { price: true, distance: true },
      }),
    ]);
    const { price, distance } = averages._avg;
    return {
      total,
      active,
      inactive: total - active,
      averageFare: formatDecimal(price),
      averageDistance: distance === null ? null : Math.round(distance),
    };
  }

  async getRouteDetail(
    id: string,
    companyId: string | null = null,
  ): Promise<RouteResponseDTO & { duration: number }> {
    const route = await this.prisma.route.findFirst({
      where: { id, ...companyFilter(companyId) },
      include: routeDetailInclude,
    });

    if (!route) {
      throw new NotFoundException(`Route with id = ${id} not found.`);
    }

    const routeStops = stopsOf(route);
    const cityIds = [
      ...new Set(
        routeStops
          .map((stop) => stop.cityId)
          .filter((cityId): cityId is string => typeof cityId === 'string'),
      ),
    ];
    const cities = cityIds.length
      ? await this.prisma.city.findMany({
          where: { id: { in: cityIds } },
          select: { id: true, cityName: true },
        })
      : [];

    return {
      id: route.id,
      originCity: cityResponse(route.originCityId, route.originCity),
      originTerminal: terminalResponse(route.originTerminal),
      destinationTerminal: terminalResponse(route.destinationTerminal),
      destinationCity: cityResponse(
        route.destinationCityId,
        route.destinationCity,
      ),
      description: route.description,
      duration: route.estimatedDurationMinutes,
      distance: route.distance,
      price: formatDecimal(route.price),
      isActive: route.isActive,
      estimatedDurationMinutes: route.estimatedDurationMinutes,
      createdBy: {
        id: route.createdBy?.id as string,
        firstName: route.createdBy?.firstName,
        lastName: route.createdBy?.lastName,
        email: route.createdBy?.email,
        phone: route.createdBy?.phone,
        profilePictureUrl: route.createdBy?.profilePictureUrl,
      },
      updatedBy: updatedByResponse(route.updatedBy),
      createdAt: route.createdAt,
      updatedAt: route.updatedAt,
      stops: routeStops.map((stop) => {
        const city = cities.find((c) => c.id === stop.cityId);
        // Stops saved by create() carry only a city name, which is kept
        // (it was dropped before 2026-12-26).
        return {
          distanceFromOrigin: stop.distanceFromOrigin,
          cityName: city?.cityName ?? stop.cityName,
          cityId: city?.id,
        };
      }),
    };
  }

  async routeOperations(
    id: string,
    companyId: string | null = null,
  ): Promise<RouteOperations> {
    await this.scopedRoute(id, companyId);
    const now = new Date();
    const open: Prisma.TripWhereInput = {
      routeId: id,
      status: { in: [...OPEN_TRIP_STATUSES] },
      departureTime: { gte: now },
    };
    const [upcomingTrips, tripsNext7Days, buses, occupancy] =
      await this.prisma.$transaction([
        this.prisma.trip.count({ where: open }),
        this.prisma.trip.count({
          where: {
            ...open,
            departureTime: {
              gte: now,
              lt: new Date(now.getTime() + 7 * DAY_MS),
            },
          },
        }),
        this.prisma.trip.findMany({
          where: open,
          distinct: ['busId'],
          select: { busId: true },
        }),
        this.prisma.trip.aggregate({
          where: {
            routeId: id,
            status: { not: 'cancelled' },
            departureTime: {
              gte: new Date(now.getTime() - 30 * DAY_MS),
              lt: now,
            },
          },
          _sum: { bookedSeats: true, totalSeats: true },
          _count: { _all: true },
        }),
      ]);
    const booked = occupancy._sum.bookedSeats ?? 0;
    const seats = occupancy._sum.totalSeats ?? 0;
    return {
      upcomingTrips,
      tripsNext7Days,
      assignedBuses: buses.length,
      averageOccupancy: seats > 0 ? Math.round((booked / seats) * 100) : null,
      occupancyTrips: occupancy._count._all,
    };
  }

  private async scopedRoute(id: string, companyId: string | null) {
    const route = await this.prisma.route.findFirst({
      where: { id, ...companyFilter(companyId) },
      select: { id: true, isActive: true, createdById: true, createdAt: true },
    });
    if (!route) {
      throw new NotFoundException(`Route with id = ${id} not found.`);
    }
    return route;
  }

  private async userExists(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    return user !== null;
  }

  private async findRoute(id: string): Promise<RouteRecord | null> {
    const route = await this.prisma.route.findUnique({ where: { id } });
    return route && toRouteRecord(route);
  }

  /**
   * The two ends must differ, and a terminal must be in its end's city. An
   * unknown terminal or city is left to the foreign key (a 400).
   */
  private async assertCorridor(route: CreateRouteDto): Promise<void> {
    if (route.origin === route.destination) {
      throw new BadRequestException(
        'The departure and destination cities must differ.',
      );
    }
    const terminals = await this.prisma.terminal.findMany({
      where: {
        id: { in: [route.originTerminalId, route.destinationTerminalId] },
      },
      select: { id: true, cityId: true },
    });
    const cityOf = new Map(terminals.map((t) => [t.id, t.cityId]));
    const origin = cityOf.get(route.originTerminalId);
    if (origin !== undefined && origin !== route.origin) {
      throw new BadRequestException(
        'The departure terminal is not in the departure city.',
      );
    }
    const destination = cityOf.get(route.destinationTerminalId);
    if (destination !== undefined && destination !== route.destination) {
      throw new BadRequestException(
        'The destination terminal is not in the destination city.',
      );
    }
  }

  /** Per company (F16, user decision): other companies may run the same pair. */
  private async assertPairFree(
    route: CreateRouteDto,
    companyId: string,
    exceptId?: string,
  ): Promise<void> {
    const existingRoute = await this.prisma.route.findFirst({
      where: {
        originCityId: route.origin,
        destinationCityId: route.destination,
        companyId,
        ...(exceptId ? { NOT: { id: exceptId } } : {}),
      },
      select: { id: true },
    });
    if (existingRoute) {
      throw new ConflictException(`Route already exists`);
    }
  }

  async create(data: {
    userId: UserRef;
    companyId: string;
    route: CreateRouteDto;
  }): Promise<RouteRecord | null | undefined> {
    const { companyId, route } = data;
    if (!data.userId) return undefined;
    const userId = userIdOf(data.userId);
    if (!userId) return undefined;

    if (!(await this.userExists(userId))) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    await this.assertPairFree(route, companyId);
    await this.assertCorridor(route);

    const isActive = route.isActive ?? true;
    const saved = await this.prisma.$transaction(async (tx) => {
      const created = await tx.route.create({
        data: {
          originCityId: route.origin,
          originTerminalId: route.originTerminalId,
          destinationCityId: route.destination,
          destinationTerminalId: route.destinationTerminalId,
          price: route.fare,
          stops: json(route.stops),
          estimatedDurationMinutes: route.duration,
          distance: route.distance,
          description: route.description,
          isActive,
          companyId,
          createdById: userId,
        },
        select: { id: true },
      });
      await recordAudit(tx, {
        actor: auditActor(data.userId),
        action: 'route.created',
        entityType: 'route',
        entityId: created.id,
        companyId,
        details: { isActive },
      });
      return created;
    });

    return await this.findRoute(saved.id);
  }

  /**
   * Saves the corridor, terminals included (they were left unchanged before
   * 2026-12-26). `isActive`, when sent and different, is a status change and
   * goes to the status history.
   */
  async update(data: {
    userId: UserRef;
    id: string;
    route: CreateRouteDto;
    companyId?: string | null;
  }): Promise<RouteRecord | null | undefined> {
    const { id, route } = data;
    if (!data.userId) return undefined;
    const userId = userIdOf(data.userId);
    if (!userId) return undefined;

    if (!(await this.userExists(userId))) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    const existingRoute = await this.prisma.route.findFirst({
      where: { id, ...companyFilter(data.companyId ?? null) },
      select: { id: true, companyId: true },
    });
    if (!existingRoute) {
      throw new NotFoundException(`Route not found`);
    }

    await this.assertPairFree(route, existingRoute.companyId, id);
    await this.assertCorridor(route);

    await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<{ isActive: boolean }[]>`
        SELECT "isActive" FROM routes WHERE id = ${id}::uuid FOR UPDATE`;
      const previous = row.isActive;
      const isActive = route.isActive ?? previous;
      await tx.route.update({
        where: { id },
        data: {
          originCityId: route.origin,
          originTerminalId: route.originTerminalId,
          destinationCityId: route.destination,
          destinationTerminalId: route.destinationTerminalId,
          price: route.fare,
          stops: json(route.stops),
          estimatedDurationMinutes: route.duration,
          distance: route.distance,
          description: route.description,
          isActive,
          updatedById: userId,
        },
      });
      await recordAudit(tx, {
        actor: auditActor(data.userId),
        action: 'route.updated',
        entityType: 'route',
        entityId: id,
        companyId: existingRoute.companyId,
      });
      if (isActive !== previous) {
        await recordAudit(tx, {
          actor: auditActor(data.userId),
          action: 'route.status_changed',
          entityType: 'route',
          entityId: id,
          companyId: existingRoute.companyId,
          details: { isActive, previousIsActive: previous },
        });
      }
    });

    return await this.findRoute(id);
  }

  /** `PATCH /routes/status/:id`, kept: flips the status (now audited). */
  async toggleRouteStatus(
    id: string,
    userId: UserRef,
    companyId: string | null = null,
  ): Promise<RouteRecord | null> {
    if (!(await this.userExists(userIdOf(userId)))) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    const route = await this.prisma.route.findFirst({
      where: { id, ...companyFilter(companyId) },
      select: { isActive: true },
    });
    if (!route) {
      throw new NotFoundException(`Route with ID ${id} not found`);
    }
    return this.setRouteStatus(id, userId, !route.isActive, companyId);
  }

  /**
   * `PATCH /routes/:id/status`: sets the status; the change and the note go
   * to the status history. The same status again records the note alone, and
   * without a note it is refused, so the history has no empty entries.
   */
  async setRouteStatus(
    id: string,
    actor: UserRef,
    isActive: boolean,
    companyId: string | null = null,
    note?: string,
  ): Promise<RouteRecord | null> {
    const userId = userIdOf(actor);
    if (!(await this.userExists(userId))) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }
    const reason = note?.trim() || undefined;

    await this.prisma.$transaction(async (tx) => {
      // Locked, so the recorded previous status is the one this change replaced.
      const [row] = await tx.$queryRaw<
        { isActive: boolean; companyId: string }[]
      >`
        SELECT "isActive", "companyId"::text AS "companyId" FROM routes
        WHERE id = ${id}::uuid FOR UPDATE`;
      // Scoped to the caller's company (F16).
      if (!row || (companyId && row.companyId !== companyId)) {
        throw new NotFoundException(`Route with ID ${id} not found`);
      }
      const previous = row.isActive;
      if (isActive === previous && !reason) {
        throw new ConflictException(
          `The route is already ${isActive ? 'active' : 'inactive'}.`,
        );
      }
      if (isActive !== previous) {
        await tx.route.update({
          where: { id },
          data: { isActive, updatedById: userId },
        });
      }
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'route.status_changed',
        entityType: 'route',
        entityId: id,
        companyId: row.companyId,
        details: { isActive, previousIsActive: previous, note: reason },
      });
    });

    return this.findRoute(id);
  }

  /**
   * The Manage Route page's history, newest first: up to 50 status changes
   * and notes, then the route's registration. A route registered before
   * 2026-12-26 has no registration entry; its row stands in for it (such
   * routes were always registered active).
   */
  async routeStatusHistory(
    id: string,
    companyId: string | null = null,
  ): Promise<RouteStatusHistoryEntry[]> {
    const route = await this.scopedRoute(id, companyId);
    const entries = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'route',
        entityId: id,
        action: { in: ['route.status_changed', 'route.created'] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: STATUS_HISTORY_LIMIT + 1,
      select: {
        id: true,
        action: true,
        actorId: true,
        createdAt: true,
        details: true,
      },
    });

    const actorIds = [
      ...new Set([
        ...(route.createdById ? [route.createdById] : []),
        ...entries.flatMap((e) => (e.actorId ? [e.actorId] : [])),
      ]),
    ];
    const actors = await this.prisma.user.findMany({
      where: { id: { in: actorIds } },
      select: { id: true, firstName: true, lastName: true, role: true },
    });
    const actorById = new Map(actors.map((a) => [a.id, a]));
    const actorOf = (actorId: string | null) =>
      (actorId && actorById.get(actorId)) || null;

    const history: RouteStatusHistoryEntry[] = entries.map((entry) => {
      const details = (
        entry.details && typeof entry.details === 'object' ? entry.details : {}
      ) as Record<string, unknown>;
      const created = entry.action === 'route.created';
      return {
        id: entry.id,
        action: created ? 'route.created' : 'route.status_changed',
        isActive: asBoolean(details.isActive) ?? true,
        previousIsActive: created ? null : asBoolean(details.previousIsActive),
        note: typeof details.note === 'string' ? details.note : null,
        at: entry.createdAt,
        actor: actorOf(entry.actorId),
      };
    });

    const changes = history
      .filter((e) => e.action === 'route.status_changed')
      .slice(0, STATUS_HISTORY_LIMIT);
    const registration = history.find((e) => e.action === 'route.created') ?? {
      id: `created-${id}`,
      action: 'route.created' as const,
      isActive: true,
      previousIsActive: null,
      note: null,
      at: route.createdAt,
      actor: actorOf(route.createdById),
    };
    return [...changes, registration];
  }
}
