import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { CreateRouteDto } from 'src/dto/create-route.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';
import { companyFilter } from 'src/common/company-scope';
import { formatDecimal } from 'src/prisma/decimal';
import { regionFromPrisma } from 'src/prisma/region';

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

@Injectable()
export class RouteService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * `companyId` is the caller's scope (F16): null for a super admin (every
   * company), the own company for company staff. The same holds for the count,
   * the detail, update and status below.
   */
  async getRoutes(
    options: PaginationDto,
    companyId: string | null = null,
  ): Promise<PaginatedResponse<RouteResponseDTO>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder } = options;
    const orderBy = resolveSort(
      sortBy,
      sortOrder,
      ROUTE_SORT_FIELDS,
      'createdAt',
    );

    // TypeORM searched a city `name` column that does not exist (every search was a
    // 500); search the origin and destination city names instead.
    const where: Prisma.RouteWhereInput = search
      ? {
          ...companyFilter(companyId),
          OR: [
            {
              originCity: {
                cityName: { contains: search, mode: 'insensitive' },
              },
            },
            {
              destinationCity: {
                cityName: { contains: search, mode: 'insensitive' },
              },
            },
          ],
        }
      : companyFilter(companyId);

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
    // Stops saved by create() carry only a city name; they resolve to no city.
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
        return {
          distanceFromOrigin: stop.distanceFromOrigin,
          cityName: city?.cityName,
          cityId: city?.id,
        };
      }),
    };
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
   * Kept as before: a rejected request returns the exception object (sent with
   * status 201) instead of throwing it, and any other failure is a 500.
   */
  async create(data: {
    userId: string;
    companyId: string;
    route: CreateRouteDto;
  }): Promise<
    RouteRecord | null | ForbiddenException | BadRequestException | undefined
  > {
    try {
      const { userId, companyId, route } = data;

      if (!userId) return undefined;

      if (!(await this.userExists(userId))) {
        return new ForbiddenException(`Forbbiden or session timeout`);
      }

      // Per company (F16, user decision): other companies may run the same pair.
      const existingRoute = await this.prisma.route.findFirst({
        where: {
          originCityId: route.origin,
          destinationCityId: route.destination,
          companyId,
        },
        select: { id: true },
      });
      if (existingRoute) {
        return new BadRequestException(`Route already exists`);
      }

      const saved = await this.prisma.route.create({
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
          isActive: true,
          companyId,
          createdById: userId,
        },
        select: { id: true },
      });

      return await this.findRoute(saved.id);
    } catch {
      throw new InternalServerErrorException();
    }
  }

  async update(data: {
    userId: string;
    id: string;
    route: CreateRouteDto;
    companyId?: string | null;
  }): Promise<
    RouteRecord | null | ForbiddenException | BadRequestException | undefined
  > {
    try {
      const { userId, id, route } = data;

      if (!userId) return undefined;

      if (!(await this.userExists(userId))) {
        return new ForbiddenException(`Forbbiden or session timeout`);
      }

      const existingRoute = await this.prisma.route.findFirst({
        where: { id, ...companyFilter(data.companyId ?? null) },
        select: { id: true },
      });
      if (!existingRoute) {
        return new BadRequestException(`Route not found`);
      }

      await this.prisma.route.update({
        where: { id },
        data: {
          originCityId: route.origin,
          destinationCityId: route.destination,
          price: route.fare,
          stops: json(route.stops),
          estimatedDurationMinutes: route.duration,
          distance: route.distance,
          description: route.description,
          updatedById: userId,
        },
      });

      return await this.findRoute(id);
    } catch {
      throw new InternalServerErrorException();
    }
  }

  async toggleRouteStatus(
    id: string,
    userId: string,
    companyId: string | null = null,
  ): Promise<RouteRecord | null> {
    if (!(await this.userExists(userId))) {
      throw new NotFoundException(`Invalid user`);
    }

    const route = await this.prisma.route.findFirst({
      where: { id, ...companyFilter(companyId) },
      select: { isActive: true },
    });
    if (!route) {
      throw new NotFoundException(`Route with ID ${id} not found`);
    }

    const result = await this.prisma.route.updateMany({
      where: { id },
      data: { isActive: !route.isActive, updatedById: userId },
    });
    if (result.count === 0) {
      throw new NotFoundException(`Route with ID ${id} not found`);
    }

    return this.findRoute(id);
  }
}
