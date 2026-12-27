import { assertRouteTakesNewTrips } from 'src/route/route.service';
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CreateTripDTO } from 'src/dto/create-trip.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { CompanyTripsQueryDto } from 'src/dto/trip-search.dto';
import { TripStatus } from 'src/enums/trip-status.enum';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import {
  BusStatus as DbBusStatus,
  TripStatus as DbTripStatus,
} from 'src/generated/prisma/enums';
import {
  citySelect,
  terminalSelect,
  toCityResponse,
  toTransportCompanyResponse,
  userPublicSelect,
} from 'src/prisma/selects';
import { formatDecimal } from 'src/prisma/decimal';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { companyFilter } from 'src/common/company-scope';
import {
  ethiopianDayFrom,
  ethiopianDayRange,
  parsePlatformDateTime,
} from 'src/common/ethiopian-time';

/** Relations returned by the trip list (TypeORM's leftJoinAndSelect set). */
const tripListInclude = {
  driver: { include: { user: { select: userPublicSelect } } },
  bus: true,
  originCity: { select: citySelect },
  destinationCity: { select: citySelect },
  originTerminal: { select: terminalSelect },
  destinationTerminal: { select: terminalSelect },
} satisfies Prisma.TripInclude;

const tripSearchInclude = {
  ...tripListInclude,
  company: true,
} satisfies Prisma.TripInclude;

const tripDetailInclude = {
  ...tripListInclude,
  bus: { include: { model: true } },
  route: true,
} satisfies Prisma.TripInclude;

type TripRow = Prisma.TripGetPayload<object>;
type TripListRow = Prisma.TripGetPayload<{ include: typeof tripListInclude }>;

type Money<T, K extends keyof T> = Omit<T, K> & { [P in K]: string };

function formatTrip<T extends TripRow>(trip: T) {
  return {
    ...trip,
    baseFare: formatDecimal(trip.baseFare),
    currentFare: formatDecimal(trip.currentFare),
  };
}

function formatTripRelations<T extends TripListRow>(trip: T) {
  return {
    ...formatTrip(trip),
    originCity: toCityResponse(trip.originCity),
    destinationCity: toCityResponse(trip.destinationCity),
  };
}

function formatRoute<T extends { price: Prisma.Decimal }>(
  route: T,
): Money<T, 'price'> {
  return { ...route, price: formatDecimal(route.price) };
}

export type TripListItem = ReturnType<typeof formatTripRelations<TripListRow>>;

/**
 * The numbered seats of a bus seat layout (rows of cells). A trip's seat rows
 * and its seat counters both come from this list (audit F06), so it must be
 * usable: at least one seat and no seat number twice (400 otherwise).
 */
/**
 * Decisions 2026-12-26: only an active bus is put on a new trip (created, or
 * swapped onto an existing one). Trips already scheduled on a bus that later
 * leaves service are unchanged.
 */
export function assertBusTakesNewTrips(bus: {
  busNumber: string;
  status: string;
}): void {
  if (bus.status !== 'active') {
    throw new BadRequestException(
      `Bus ${bus.busNumber} is ${bus.status}: only an active bus can be put on a trip.`,
    );
  }
}

export function seatNumbersOf(seatLayout: Prisma.JsonValue): string[] {
  const rows: unknown[] = Array.isArray(seatLayout) ? seatLayout : [];
  const seatNumbers: string[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const cell of row as { seatNumber?: unknown }[]) {
      // Only text or number seat numbers count; empty, null or other values
      // mark cells that are not seats (aisle, door, ...).
      const seatNumber = cell?.seatNumber;
      if (typeof seatNumber === 'string' && seatNumber !== '') {
        seatNumbers.push(seatNumber);
      } else if (typeof seatNumber === 'number') {
        seatNumbers.push(String(seatNumber));
      }
    }
  }

  if (seatNumbers.length === 0) {
    throw new BadRequestException(
      'The bus seat layout has no numbered seats. Fix the bus layout first.',
    );
  }
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const seatNumber of seatNumbers) {
    if (seen.has(seatNumber)) repeated.add(seatNumber);
    seen.add(seatNumber);
  }
  if (repeated.size > 0) {
    throw new BadRequestException(
      `Seat number ${[...repeated].join(', ')} appears more than once in the bus seat layout. Fix the bus layout first.`,
    );
  }
  return seatNumbers;
}

/** Where a trip runs: always its route's cities and terminals. */
export const TRIP_PLACE_FIELDS = [
  'originCityId',
  'destinationCityId',
  'originTerminalId',
  'destinationTerminalId',
] as const;
export type TripPlaces = Record<(typeof TRIP_PLACE_FIELDS)[number], string>;

/**
 * A trip's cities and terminals come from its route (decision 2026-12-27):
 * values sent with the trip are optional, and must be the route's (400
 * otherwise), so a trip can never run somewhere its route does not.
 */
export function placesFromRoute(
  route: TripPlaces,
  sent: Partial<Record<keyof TripPlaces, string | undefined>>,
): TripPlaces {
  const wrong = TRIP_PLACE_FIELDS.filter(
    (field) => sent[field] !== undefined && sent[field] !== route[field],
  );
  if (wrong.length > 0) {
    throw new BadRequestException(
      `The trip's cities and terminals come from its route; ${wrong.join(', ')} ${wrong.length === 1 ? 'does' : 'do'} not match the route.`,
    );
  }
  return {
    originCityId: route.originCityId,
    destinationCityId: route.destinationCityId,
    originTerminalId: route.originTerminalId,
    destinationTerminalId: route.destinationTerminalId,
  };
}

/** Who may be a trip's onboard conductor (F30): a conductor or checker. */
export const TRIP_CONDUCTOR_ROLES = ['CONDUCTOR', 'CHECKER'] as const;

/**
 * The conductor chosen on the trip form: an enabled conductor or checker of
 * the trip's company (400 otherwise, as for the boarding assignment).
 */
export async function findTripConductor(
  db: Pick<Prisma.TransactionClient, 'user'>,
  companyId: string,
  conductorId: string,
): Promise<{ id: string }> {
  const conductor = await db.user.findFirst({
    where: {
      id: conductorId,
      companyId,
      realm: 'TRANSPORT_COMPANY',
      role: { in: [...TRIP_CONDUCTOR_ROLES] },
      enabled: true,
    },
    select: { id: true },
  });
  if (!conductor) {
    throw new BadRequestException(
      'The conductor must be an enabled conductor or checker of your company.',
    );
  }
  return conductor;
}

/** A validated trip date-time (CreateTripDTO) as an instant. */
function tripInstant(text: string): Date {
  const instant = parsePlatformDateTime(text);
  if (!instant) {
    throw new BadRequestException('Date must be in format: YYYY-MM-DDTHH:MM');
  }
  return instant;
}

@Injectable()
export class TripService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The company's trips by departure (F48: paged, and searched by origin or
   * destination city, bus number or plate).
   */
  async findAllTrips(
    options: Pick<CompanyTripsQueryDto, 'search'> & {
      page?: number;
      limit?: number;
    },
    companyId?: string,
  ): Promise<PaginatedResponse<TripListItem>> {
    const page = options.page ?? 1;
    const limit = options.limit ?? 10;
    // TypeORM compared `companyId = NULL` without a company: no trips.
    if (!companyId) return buildPaginatedResponse([], 0, page, limit);

    const search = options.search?.trim();
    const contains = { contains: search, mode: 'insensitive' as const };
    const where: Prisma.TripWhereInput = {
      companyId,
      ...(search
        ? {
            OR: [
              { originCity: { cityName: contains } },
              { destinationCity: { cityName: contains } },
              { bus: { busNumber: contains } },
              { bus: { plateNumber: contains } },
            ],
          }
        : {}),
    };
    const [trips, total] = await Promise.all([
      this.prisma.trip.findMany({
        where,
        include: tripListInclude,
        orderBy: [{ departureTime: 'asc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.trip.count({ where }),
    ]);

    return buildPaginatedResponse(
      trips.map((trip) => formatTripRelations(trip)),
      total,
      page,
      limit,
    );
  }

  /** Not routed by TripController. */
  async searchTrips(
    options: PaginationDto & {
      departureCityId: string;
      arrivalCityId: string;
      departureDate: string;
    },
  ) {
    const { departureCityId, arrivalCityId } = options;
    if (!departureCityId || !arrivalCityId) return [];

    const trips = await this.prisma.trip.findMany({
      where: {
        originCityId: departureCityId,
        destinationCityId: arrivalCityId,
      },
      include: tripSearchInclude,
      orderBy: [{ departureTime: 'asc' }, { id: 'asc' }],
    });

    return trips.map((trip) => ({
      ...formatTripRelations(trip),
      company: toTransportCompanyResponse(trip.company),
    }));
  }

  async getDetail(id: string, companyId: string) {
    if (!companyId) return null;

    const trip = await this.prisma.trip.findFirst({
      where: { id, companyId },
      include: tripDetailInclude,
    });

    if (!trip) return null;

    return {
      ...formatTripRelations(trip),
      route: formatRoute(trip.route),
    };
  }

  async findAllBusses(
    options: { page?: number; limit?: number; departureDate: string },
    companyId: string,
  ): Promise<PaginatedResponse<unknown>> {
    const { page = 1, limit = 100 } = options;

    // TypeORM compared `companyId = NULL` without a company: no buses.
    if (!companyId) return buildPaginatedResponse([], 0, page, limit);

    // F36: the Ethiopian day of the requested departure
    const day = ethiopianDayFrom(options.departureDate);
    if (!day) throw new BadRequestException('departureDate must be a date.');
    const { gte: startOfDay, lte: endOfDay } = ethiopianDayRange(day);

    // Buses already scheduled on the requested date
    const scheduledTrips = await this.prisma.trip.findMany({
      where: {
        status: TripStatus.SCHEDULED as string as DbTripStatus,
        companyId,
        departureTime: { gte: startOfDay, lte: endOfDay },
      },
      select: { busId: true },
    });

    const where: Prisma.BusWhereInput = {
      companyId,
      status: DbBusStatus.active,
      id: { notIn: scheduledTrips.map((t) => t.busId) },
    };

    const [data, totalItems] = await Promise.all([
      this.prisma.bus.findMany({
        where,
        include: {
          model: true,
          // F56: only the current assignment, and only the driver fields shown
          driverBuses: {
            where: { isActive: true },
            orderBy: { assignedAt: 'desc' },
            take: 1,
            select: {
              isActive: true,
              driver: {
                select: {
                  id: true,
                  user: {
                    select: {
                      firstName: true,
                      lastName: true,
                      email: true,
                      phone: true,
                      gender: true,
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.bus.count({ where }),
    ]);

    const busses = data.map((bus) => {
      const activeAssignment = bus.driverBuses.find((d) => d.isActive);
      return {
        id: bus.id,
        busModelId: bus.busModelId,
        model: bus.model.model,
        manufacturer: bus.model.manufacturer,
        totalSeats: bus.model.totalSeats,
        yearOfManufactur: bus.model.yearOfManufacture,
        plateNumber: bus.plateNumber,
        busNumber: bus.busNumber,
        driver: activeAssignment
          ? {
              id: activeAssignment.driver.id,
              firstName: activeAssignment.driver.user.firstName,
              lastName: activeAssignment.driver.user.lastName,
              email: activeAssignment.driver.user.email,
              phone: activeAssignment.driver.user.phone,
              gender: activeAssignment.driver.user.gender,
            }
          : null,
        createdAt: bus.createdAt,
        updatedAt: bus.updatedAt,
      };
    });

    return buildPaginatedResponse(busses, totalItems, page, limit);
  }

  /** Trip counts by status: one company, or every company when null (F35). */
  async getStats(
    companyId: string | null,
  ): Promise<{ status: string; count: number }[]> {
    const scope = companyFilter(companyId);
    const statuses = Object.values(TripStatus);

    // F56: one grouped count instead of one count per status
    const grouped = await this.prisma.trip.groupBy({
      by: ['status'],
      where: scope,
      _count: { _all: true },
    });
    const byStatus = new Map<string, number>(
      grouped.map((row) => [row.status as string, row._count._all]),
    );
    const counts = statuses.map((status) => ({
      status,
      count: byStatus.get(status) ?? 0,
    }));
    const totalTrips = grouped.reduce((sum, row) => sum + row._count._all, 0);

    return [{ status: 'total_trips', count: totalTrips }, ...counts];
  }

  async create(data: {
    userId: string;
    trip: CreateTripDTO;
    companyId: string;
  }) {
    const { userId, trip: _trip, companyId } = data;

    if (!userId) return undefined;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!user) {
      throw new UnauthorizedException(
        'Your session is no longer valid. Please log in again.',
      );
    }

    const existingCompany = companyId
      ? await this.prisma.transportCompany.findUnique({
          where: { id: companyId },
        })
      : null;

    if (!existingCompany) {
      throw new NotFoundException(`Company not found.`);
    }

    // The bus, driver and route must belong to the trip's company (F16): another
    // company's is reported as not found.
    const existingBus = _trip.busId
      ? await this.prisma.bus.findFirst({
          where: { id: _trip.busId, companyId: existingCompany.id },
          include: { model: true },
        })
      : null;

    if (!existingBus) {
      throw new NotFoundException(`Bus with id = ${_trip.busId} not found`);
    }
    assertBusTakesNewTrips(existingBus);

    const existingDriver = _trip.driverId
      ? await this.prisma.driver.findFirst({
          where: { id: _trip.driverId, companyId: existingCompany.id },
        })
      : null;

    if (!existingDriver) {
      throw new NotFoundException(
        `Driver with id = ${_trip.driverId} not found`,
      );
    }

    const existingRoute = _trip.routeId
      ? await this.prisma.route.findFirst({
          where: { id: _trip.routeId, companyId: existingCompany.id },
        })
      : null;

    if (!existingRoute) {
      throw new NotFoundException(`Route with id = ${_trip.routeId} not found`);
    }
    assertRouteTakesNewTrips(existingRoute);
    const places = placesFromRoute(existingRoute, _trip);

    const conductor = _trip.conductorId
      ? await findTripConductor(
          this.prisma,
          existingCompany.id,
          _trip.conductorId,
        )
      : null;

    // The counters are the number of seat rows created, not the model's
    // `totalSeats`, which is entered separately and can differ (audit F06).
    const seatNumbers = seatNumbersOf(existingBus.seatLayout);

    const trip = await this.prisma.$transaction(async (tx) => {
      const created = await tx.trip.create({
        data: {
          ...places,
          // F36: a time without an offset is Ethiopian time
          departureTime: tripInstant(_trip.departureDateTime),
          arrivalTime: tripInstant(_trip.arrivalDateTime),
          estimatedDuration: _trip.estimatedDuration,

          baseFare: _trip.fare,
          currentFare: _trip.fare,

          totalSeats: seatNumbers.length,
          availableSeats: seatNumbers.length,
          bookedSeats: 0,

          status: TripStatus.SCHEDULED as string as DbTripStatus,

          driverId: existingDriver.id,
          busId: existingBus.id,
          companyId: existingCompany.id,
          routeId: existingRoute.id,
          ...(conductor ? { conductorId: conductor.id } : {}),
        },
      });

      await tx.tripSeat.createMany({
        data: seatNumbers.map((seatNumber) => ({
          tripId: created.id,
          seatNumber,
        })),
      });

      return created;
    });

    return {
      ...formatTrip(trip),
      driver: existingDriver,
      bus: existingBus,
      company: toTransportCompanyResponse(existingCompany),
      route: formatRoute(existingRoute),
    };
  }
}
