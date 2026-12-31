import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  ETHIOPIAN_MOBILE,
  normalizeEthiopianPhone,
} from 'src/common/ethiopian-phone';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { PaginationDto } from 'src/dto/pagination.dto';
import {
  CreateSavedPassengerDto,
  UpdateSavedPassengerDto,
} from 'src/dto/saved-passenger.dto';

const NOT_FOUND = 'Saved passenger not found.';
const DUPLICATE_ID =
  'A saved passenger with this national ID is already in your list.';

const FIELDS = {
  id: true,
  label: true,
  fullName: true,
  phoneNumber: true,
  idNumber: true,
  createdAt: true,
  updatedAt: true,
  // "N trips booked" (decision 2026-12-31): seats still held on a paid booking.
  // One seat per booking: a saved passenger appears once in a booking.
  _count: {
    select: {
      bookingPassengers: {
        where: {
          cancelledAt: null,
          booking: { status: { in: ['confirmed', 'completed'] } },
        },
      },
    },
  },
} satisfies Prisma.SavedPassengerSelect;

type Row = Prisma.SavedPassengerGetPayload<{ select: typeof FIELDS }>;

/** A booking passenger as the booking flow uses it (CreateBookingDTO). */
export interface BookingPassengerInput {
  fullName?: string;
  phone?: string;
  idNumber?: string;
  seatNumber: string;
  savedPassengerId?: string;
  save?: boolean;
}

/** One spelling per national ID: trimmed and upper-cased; blank is none. */
export function normalizeIdNumber(
  idNumber: string | null | undefined,
): string | null {
  const value = idNumber?.trim().toUpperCase();
  return value ? value : null;
}

function toResponse(row: Row) {
  return {
    id: row.id,
    label: row.label,
    fullName: row.fullName,
    phone: row.phoneNumber,
    idNumber: row.idNumber,
    tripCount: row._count.bookingPassengers,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

/**
 * F42 (PB09, PR01–PR07; decisions 2026-12-21): a signed-in passenger's address
 * book of the people they book for. Only its owner sees or uses an entry. A
 * booking copies the entry's details, so later edits or deletes never change it.
 * No limit per account; a national ID appears once per account, a phone may
 * repeat.
 */
@Injectable()
export class SavedPassengersService {
  constructor(private prisma: PrismaService) {}

  async list(ownerId: string, options: PaginationDto) {
    const page = options.page ?? 1;
    const limit = options.limit ?? 10;
    const search = options.search?.trim();
    const where: Prisma.SavedPassengerWhereInput = { ownerId };
    if (search) {
      const phone = ETHIOPIAN_MOBILE.test(search)
        ? normalizeEthiopianPhone(search)
        : search;
      where.OR = [
        { fullName: { contains: search, mode: 'insensitive' } },
        { label: { contains: search, mode: 'insensitive' } },
        { phoneNumber: { contains: phone } },
        { idNumber: { contains: search.toUpperCase() } },
      ];
    }

    const [rows, totalItems] = await Promise.all([
      this.prisma.savedPassenger.findMany({
        where,
        select: FIELDS,
        orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.savedPassenger.count({ where }),
    ]);
    return buildPaginatedResponse(
      rows.map(toResponse),
      totalItems,
      page,
      limit,
    );
  }

  async get(ownerId: string, id: string) {
    const row = await this.prisma.savedPassenger.findFirst({
      where: { id, ownerId },
      select: FIELDS,
    });
    if (!row) throw new NotFoundException(NOT_FOUND);
    return toResponse(row);
  }

  async create(ownerId: string, dto: CreateSavedPassengerDto) {
    try {
      const row = await this.prisma.savedPassenger.create({
        data: {
          ownerId,
          fullName: dto.fullName.trim(),
          phoneNumber: dto.phone ? normalizeEthiopianPhone(dto.phone) : null,
          idNumber: normalizeIdNumber(dto.idNumber),
          label: dto.label?.trim() || null,
        },
        select: FIELDS,
      });
      return toResponse(row);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException(DUPLICATE_ID);
      throw error;
    }
  }

  async update(ownerId: string, id: string, dto: UpdateSavedPassengerDto) {
    const data: Prisma.SavedPassengerUpdateManyMutationInput = {};
    if (dto.fullName !== undefined) data.fullName = dto.fullName.trim();
    if (dto.phone !== undefined) {
      data.phoneNumber = dto.phone ? normalizeEthiopianPhone(dto.phone) : null;
    }
    if (dto.idNumber !== undefined) {
      data.idNumber = normalizeIdNumber(dto.idNumber);
    }
    if (dto.label !== undefined) data.label = dto.label?.trim() || null;
    if (Object.keys(data).length === 0) {
      throw new BadRequestException('Nothing to change.');
    }

    try {
      // Scoped to the owner: another account's entry is "not found".
      const { count } = await this.prisma.savedPassenger.updateMany({
        where: { id, ownerId },
        data,
      });
      if (count === 0) throw new NotFoundException(NOT_FOUND);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictException(DUPLICATE_ID);
      throw error;
    }
    return this.get(ownerId, id);
  }

  /** Past bookings keep their copied details; only their link is cleared. */
  async remove(ownerId: string, id: string) {
    const { count } = await this.prisma.savedPassenger.deleteMany({
      where: { id, ownerId },
    });
    if (count === 0) throw new NotFoundException(NOT_FOUND);
    return { id, deleted: true };
  }

  /**
   * Booking passengers given by `savedPassengerId` get the entry's name, phone
   * and ID (details sent with it are ignored). Only a signed-in passenger may
   * use or save entries, and only their own.
   */
  async resolveForBooking<T extends BookingPassengerInput>(
    ownerId: string | null,
    passengers: T[],
  ): Promise<(T & { fullName: string })[]> {
    const ids = passengers
      .map((p) => p.savedPassengerId)
      .filter((id): id is string => !!id);
    if (!ownerId) {
      if (ids.length > 0 || passengers.some((p) => p.save)) {
        throw new BadRequestException(
          'Only a signed-in passenger can use or save saved passengers.',
        );
      }
      return passengers as (T & { fullName: string })[];
    }
    if (new Set(ids).size !== ids.length) {
      throw new BadRequestException(
        'The same saved passenger appears more than once in this booking.',
      );
    }

    const rows = ids.length
      ? await this.prisma.savedPassenger.findMany({
          where: { id: { in: ids }, ownerId },
          select: {
            id: true,
            fullName: true,
            phoneNumber: true,
            idNumber: true,
          },
        })
      : [];
    const byId = new Map(rows.map((row) => [row.id, row]));

    return passengers.map((p) => {
      if (!p.savedPassengerId) {
        if (!p.fullName?.trim()) {
          throw new BadRequestException(
            "Each passenger needs a full name or a saved passenger's id.",
          );
        }
        return p as T & { fullName: string };
      }
      const row = byId.get(p.savedPassengerId);
      if (!row) throw new NotFoundException(NOT_FOUND);
      return {
        ...p,
        fullName: row.fullName,
        phone: row.phoneNumber ?? undefined,
        idNumber: row.idNumber ?? undefined,
        save: false,
      };
    });
  }

  /**
   * "Save this passenger" on a booking (decision: opt-in per passenger). An
   * entry already in the list is reused: the same national ID, or, without an
   * ID, the same name and phone. Runs in the booking's transaction, so the entry
   * exists only if the booking does. Returns the entry's id.
   */
  async saveFromBooking(
    tx: Prisma.TransactionClient,
    ownerId: string,
    passenger: { fullName: string; phone: string | null; idNumber?: string },
  ): Promise<string> {
    const fullName = passenger.fullName.trim();
    const idNumber = normalizeIdNumber(passenger.idNumber);

    const existing = idNumber
      ? await tx.savedPassenger.findFirst({
          where: { ownerId, idNumber },
          select: { id: true },
        })
      : await tx.savedPassenger.findFirst({
          where: {
            ownerId,
            fullName: { equals: fullName, mode: 'insensitive' },
            phoneNumber: passenger.phone,
          },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
    if (existing) return existing.id;

    // ON CONFLICT DO NOTHING: a parallel booking may save the same ID first.
    await tx.savedPassenger.createMany({
      data: [
        {
          ownerId,
          fullName: fullName.slice(0, 100),
          phoneNumber: passenger.phone,
          idNumber: idNumber?.slice(0, 50) ?? null,
        },
      ],
      skipDuplicates: true,
    });
    const saved = await tx.savedPassenger.findFirstOrThrow({
      where: idNumber
        ? { ownerId, idNumber: idNumber.slice(0, 50) }
        : {
            ownerId,
            fullName: fullName.slice(0, 100),
            phoneNumber: passenger.phone,
          },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    return saved.id;
  }
}
