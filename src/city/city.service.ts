import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { auditActor, recordAudit, type UserRef } from 'src/audit/audit-log';
import { CityListQueryDto } from 'src/dto/city-list-query.dto';
import { CreateCityDTO } from 'src/dto/create-city.dto';
import { UpdateCityDTO } from 'src/dto/update-city.dto';
import { REGION } from 'src/enums/region.enum';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { regionFromPrisma, regionToPrisma } from 'src/prisma/region';
import {
  CityResponse,
  citySelect,
  toCityResponse,
  userPublicSelect,
} from 'src/prisma/selects';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';

const CITY_SORT_FIELDS = [
  'id',
  'region',
  'cityName',
  'createdAt',
  'updatedAt',
] as const;

export interface CityStats {
  totalCities: number;
  /** Regions with at least one city. */
  regionsCovered: number;
  totalRegions: number;
  /** Cities with at least one active terminal. */
  citiesWithTerminals: number;
  /** Cities that an active route leaves from or arrives at. */
  citiesOnRoutes: number;
}

export type CityDetailResponse = CityResponse & {
  /** What uses the city now: active routes from or to it, its active terminals. */
  usage: { activeRoutes: number; activeTerminals: number };
};

@Injectable()
export class CityService {
  private readonly logger = new Logger(CityService.name);

  constructor(private readonly prisma: PrismaService) {}

  async findAll(
    options: CityListQueryDto,
  ): Promise<PaginatedResponse<CityResponse>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder, region } = options;

    // TypeORM searched a non-existent `cities.name` column, so any search failed
    // with a 500. The search matches the city name, or the name of its region.
    const term = search?.trim();
    const regionsMatching = term
      ? Object.values(REGION).filter((r) =>
          r.toLowerCase().includes(term.toLowerCase()),
        )
      : [];
    const where: Prisma.CityWhereInput = {
      ...(region ? { region: regionToPrisma(region) } : {}),
      ...(term
        ? {
            OR: [
              { cityName: { contains: term, mode: 'insensitive' } },
              ...(regionsMatching.length > 0
                ? [{ region: { in: regionsMatching.map(regionToPrisma) } }]
                : []),
            ],
          }
        : {}),
    };

    const sort = resolveSort(sortBy, sortOrder, CITY_SORT_FIELDS, 'createdAt');
    // Grouped by region: its cities follow in name order. Regions sort in the
    // enum's order (the chartered cities first).
    const orderBy: Prisma.CityOrderByWithRelationInput[] =
      'region' in sort ? [sort, { cityName: 'asc' }] : [sort];

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.city.findMany({
        where,
        select: citySelect,
        orderBy,
        ...toSkipTake(page, limit),
      }),
      this.prisma.city.count({ where }),
    ]);

    return buildPaginatedResponse(
      rows.map(toCityResponse),
      totalItems,
      page,
      limit,
    );
  }

  /**
   * The cities page's summary. A terminal or route counts only while active; a
   * city served by a route is its origin or its destination.
   */
  async cityStats(): Promise<CityStats> {
    const [row] = await this.prisma.$queryRaw<
      {
        total: number;
        regions: number;
        withTerminals: number;
        onRoutes: number;
      }[]
    >`
      SELECT count(*)::int AS total,
             count(DISTINCT c.region)::int AS regions,
             count(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM terminals t
               WHERE t."cityId" = c.id AND t."isActive"))::int AS "withTerminals",
             count(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM routes r
               WHERE r."isActive"
                 AND (r."originCityId" = c.id OR r."destinationCityId" = c.id)))::int AS "onRoutes"
      FROM cities c`;

    return {
      totalCities: row.total,
      regionsCovered: row.regions,
      totalRegions: Object.values(REGION).length,
      citiesWithTerminals: row.withTerminals,
      citiesOnRoutes: row.onRoutes,
    };
  }

  /** One city for the Edit City page, or null when there is none. */
  async findOne(id: string): Promise<CityDetailResponse | null> {
    const [city, activeRoutes, activeTerminals] =
      await this.prisma.$transaction([
        this.prisma.city.findUnique({ where: { id }, select: citySelect }),
        this.prisma.route.count({
          where: {
            isActive: true,
            OR: [{ originCityId: id }, { destinationCityId: id }],
          },
        }),
        this.prisma.terminal.count({ where: { cityId: id, isActive: true } }),
      ]);
    if (!city) return null;
    return {
      ...toCityResponse(city),
      usage: { activeRoutes, activeTerminals },
    };
  }

  /**
   * Renames a city or moves it to another region. Routes, trips and terminals
   * refer to it by id, so they follow. The same name rule as create(): one per
   * region whatever the letter case, the city's own name excepted. Audited.
   */
  async update(
    id: string,
    data: UpdateCityDTO,
    actor: UserRef,
  ): Promise<CityResponse> {
    const userId = typeof actor === 'string' ? actor : actor.userId;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const city = await tx.city.findUnique({
          where: { id },
          select: citySelect,
        });
        if (!city)
          throw new NotFoundException(`City with id = ${id} not found.`);

        const regionFrom = regionFromPrisma(city.region);
        const region = data.region ?? regionFrom;
        const cityName = data.cityName ?? city.cityName;
        const fields = [
          ...(cityName !== city.cityName ? ['cityName'] : []),
          ...(region !== regionFrom ? ['region'] : []),
        ];
        if (fields.length === 0) return toCityResponse(city);

        const existing = await tx.city.findFirst({
          where: {
            id: { not: id },
            region: regionToPrisma(region),
            cityName: { equals: cityName, mode: 'insensitive' },
          },
          select: { cityName: true },
        });
        if (existing) {
          throw new ConflictException(
            `${existing.cityName} is already registered in ${region}.`,
          );
        }

        const updated = await tx.city.update({
          where: { id },
          data: {
            region: regionToPrisma(region),
            cityName,
            updatedById: userId,
            updatedAt: new Date(),
          },
          select: citySelect,
        });
        // Field names and regions only: no names in audit details.
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'city.updated',
          entityType: 'city',
          entityId: id,
          details: {
            fields,
            regionFrom: region !== regionFrom ? regionFrom : undefined,
            regionTo: region !== regionFrom ? region : undefined,
          },
        });
        return toCityResponse(updated);
      });
    } catch (error) {
      if (
        error instanceof NotFoundException ||
        error instanceof ConflictException
      ) {
        throw error;
      }
      // A city saved with the same region and name meanwhile (unique index).
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'City with this region and name already exists',
        );
      }
      this.logger.error(
        `City update failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new InternalServerErrorException('Failed to update city');
    }
  }

  async create(userId: string, data: CreateCityDTO) {
    // The unique index is case-sensitive: without this, "adama" could be added
    // beside "Adama" in the same region.
    const existing = await this.prisma.city.findFirst({
      where: {
        region: regionToPrisma(data.region),
        cityName: { equals: data.cityName, mode: 'insensitive' },
      },
      select: { cityName: true },
    });
    if (existing) {
      throw new ConflictException(
        `${existing.cityName} is already registered in ${data.region}.`,
      );
    }

    try {
      const now = new Date();
      const city = await this.prisma.city.create({
        data: {
          region: regionToPrisma(data.region),
          cityName: data.cityName,
          createdById: userId,
          updatedById: userId,
          createdAt: now,
          updatedAt: now,
        },
        select: {
          ...citySelect,
          createdByUser: { select: userPublicSelect },
          updatedByUser: { select: userPublicSelect },
        },
      });

      return {
        ...toCityResponse(city),
        createdByUser: city.createdByUser,
        updatedByUser: city.updatedByUser,
      };
    } catch (error) {
      // The TypeORM version looked for '23505' in the error message, which never
      // contains it, so duplicates surfaced as 500. P2002 = unique constraint.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException(
          'City with this region and name already exists',
        );
      }

      // The message only: the error object carries the query and its values (F60).
      this.logger.error(
        `City creation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new InternalServerErrorException('Failed to create city');
    }
  }
}
