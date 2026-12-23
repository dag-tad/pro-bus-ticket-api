import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { CreateCityDTO } from 'src/dto/create-city.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { regionToPrisma } from 'src/prisma/region';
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

@Injectable()
export class CityService {
  private readonly logger = new Logger(CityService.name);

  constructor(private readonly prisma: PrismaService) {}

  async findAll(
    options: PaginationDto,
  ): Promise<PaginatedResponse<CityResponse>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder } = options;

    // TypeORM searched a non-existent `cities.name` column, so any search failed
    // with a 500. The search now matches the city name.
    const where: Prisma.CityWhereInput = search
      ? { cityName: { contains: search, mode: 'insensitive' } }
      : {};

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.city.findMany({
        where,
        select: citySelect,
        orderBy: resolveSort(sortBy, sortOrder, CITY_SORT_FIELDS, 'createdAt'),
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

  async create(userId: string, data: CreateCityDTO) {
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
