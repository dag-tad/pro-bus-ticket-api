import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CreateTerminalDTO } from 'src/dto/create-terminal.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { UpdateTerminalDTO } from 'src/dto/update-terminal.dto';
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

type TerminalRow = Prisma.TerminalGetPayload<{ select: typeof terminalSelect }>;
type TerminalWithCityRow = Prisma.TerminalGetPayload<{
  select: typeof terminalWithCitySelect;
}>;
export type TerminalResponse = TerminalRow & { city?: CityResponse | null };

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

  async findAllTerminals(
    options: PaginationDto,
  ): Promise<PaginatedResponse<TerminalResponse>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder } = options;

    const where: Prisma.TerminalWhereInput = search
      ? { name: { contains: search, mode: 'insensitive' } }
      : {};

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

  async create(terminal: CreateTerminalDTO) {
    // The TypeORM version had a duplicate-name check that could never fire (it
    // tested an un-awaited promise). Behaviour kept: no duplicate check here.
    const created = await this.prisma.terminal.create({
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
        isActive: true,
      },
      select: terminalSelect,
    });

    // TypeORM returned the saved object, whose city was only `{ id }`.
    return { ...created, city: { id: terminal.cityId } };
  }

  async update(id: string, terminal: UpdateTerminalDTO) {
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
    await this.prisma.terminal.updateMany({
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
}
