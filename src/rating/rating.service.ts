import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { Prisma } from 'src/generated/prisma/client';
import { CompanyStatus } from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import {
  HideRatingDto,
  RatingListQueryDto,
  RespondToRatingDto,
  SubmitRatingDto,
} from 'src/dto/rating.dto';
import {
  auditActor,
  type ActorRef,
  recordAudit,
  type UserRef,
  userIdOf,
} from 'src/audit/audit-log';

const CODE_NOT_FOUND = 'Rating code not found.';
const REVIEW_NOT_FOUND = 'Review not found.';
const COMPANY_NOT_FOUND = 'Transport company not found.';
const ALREADY_RATED = 'This trip has already been rated with this code.';
const CODE_EXPIRED = 'This rating code has expired.';

/** Codes are 8 characters of A–Z and 2–9; typed in any case. */
function normalizeCode(code: string): string | null {
  const value = code.trim().toUpperCase();
  return /^[A-Z0-9]{1,16}$/.test(value) ? value : null;
}

/** Only the first name is ever public. */
function firstName(name: string | null): string | null {
  return name?.trim().split(/\s+/)[0] || null;
}

const reviewSelect = {
  id: true,
  rating: true,
  comment: true,
  passengerName: true,
  passengerPhone: true,
  isVerified: true,
  response: true,
  respondedAt: true,
  hiddenAt: true,
  hiddenReason: true,
  createdAt: true,
  companyId: true,
  company: { select: { name: true } },
  booking: { select: { bookingReference: true } },
  ratingRequest: {
    select: {
      trip: {
        select: {
          id: true,
          departureTime: true,
          originCity: { select: { cityName: true } },
          destinationCity: { select: { cityName: true } },
        },
      },
    },
  },
} satisfies Prisma.CompanyRatingSelect;

type ReviewRow = Prisma.CompanyRatingGetPayload<{
  select: typeof reviewSelect;
}>;

function tripOf(row: ReviewRow) {
  const trip = row.ratingRequest?.trip;
  return trip
    ? {
        id: trip.id,
        origin: trip.originCity.cityName,
        destination: trip.destinationCity.cityName,
        departureTime: trip.departureTime,
      }
    : null;
}

/** What anyone may see: no phone, first name only. */
function publicReview(row: ReviewRow) {
  return {
    id: row.id,
    rating: row.rating,
    comment: row.comment,
    passengerName: firstName(row.passengerName),
    verified: row.isVerified,
    createdAt: row.createdAt,
    response: row.response,
    respondedAt: row.respondedAt,
  };
}

/** The company's own view: who and which trip, and whether it is hidden. */
function companyReview(row: ReviewRow) {
  return {
    ...publicReview(row),
    passengerName: row.passengerName,
    bookingReference: row.booking?.bookingReference ?? null,
    trip: tripOf(row),
    hidden: row.hiddenAt !== null,
    hiddenAt: row.hiddenAt,
    hiddenReason: row.hiddenReason,
  };
}

/** The super admin's view adds the company and the phone (disputes). */
function adminReview(row: ReviewRow) {
  return {
    ...companyReview(row),
    passengerPhone: row.passengerPhone,
    company: { id: row.companyId, name: row.company.name },
  };
}

/**
 * F45 (SRD FR17, RR01–RR05, TC08; decisions 2026-12-21): passengers rate a
 * completed trip with the code from their rating prompt SMS; the reviews are
 * public with the company's average; the company admin replies; the super
 * admin hides abusive reviews, which then are neither shown nor counted.
 */
@Injectable()
export class RatingService {
  constructor(private readonly prisma: PrismaService) {}

  /** What the rating page shows for a code. */
  async getRequest(rawCode: string) {
    const code = normalizeCode(rawCode);
    const request = code
      ? await this.prisma.ratingRequest.findUnique({
          where: { code },
          select: {
            code: true,
            passengerName: true,
            expiresAt: true,
            ratingId: true,
            company: { select: { name: true } },
            trip: {
              select: {
                departureTime: true,
                originCity: { select: { cityName: true } },
                destinationCity: { select: { cityName: true } },
              },
            },
          },
        })
      : null;
    if (!request) throw new NotFoundException(CODE_NOT_FOUND);
    return {
      code: request.code,
      passengerName: firstName(request.passengerName),
      company: request.company.name,
      origin: request.trip.originCity.cityName,
      destination: request.trip.destinationCity.cityName,
      departureTime: request.trip.departureTime,
      expiresAt: request.expiresAt,
      expired: request.expiresAt.getTime() <= Date.now(),
      rated: request.ratingId !== null,
    };
  }

  /** One rating per code (RR01); the code is then used up. */
  async submit(rawCode: string, dto: SubmitRatingDto) {
    const code = normalizeCode(rawCode);
    if (!code) throw new NotFoundException(CODE_NOT_FOUND);

    const id = await this.prisma.$transaction(async (tx) => {
      const request = await tx.ratingRequest.findUnique({
        where: { code },
        select: {
          id: true,
          companyId: true,
          bookingId: true,
          phone: true,
          passengerName: true,
          expiresAt: true,
          ratingId: true,
        },
      });
      if (!request) throw new NotFoundException(CODE_NOT_FOUND);
      if (request.ratingId) throw new ConflictException(ALREADY_RATED);
      if (request.expiresAt.getTime() <= Date.now()) {
        throw new GoneException(CODE_EXPIRED);
      }
      const rating = await tx.companyRating.create({
        data: {
          rating: dto.rating,
          comment: dto.comment ?? null,
          passengerName: request.passengerName,
          passengerPhone: request.phone,
          companyId: request.companyId,
          bookingId: request.bookingId,
          isVerified: true,
        },
        select: { id: true },
      });
      // Only while unused: of two submissions at once, the second waits for
      // the first, finds the code used and is rolled back (409).
      const claimed = await tx.ratingRequest.updateMany({
        where: { id: request.id, ratingId: null },
        data: { ratingId: rating.id },
      });
      if (claimed.count !== 1) throw new ConflictException(ALREADY_RATED);
      return rating.id;
    });
    return publicReview(await this.findReview(id));
  }

  /** A company's average (shown reviews only) and how many of each star. */
  async summaryOf(companyId: string) {
    const where = { companyId, hiddenAt: null };
    const [all, byStar] = await Promise.all([
      this.prisma.companyRating.aggregate({
        where,
        _avg: { rating: true },
        _count: { _all: true },
      }),
      this.prisma.companyRating.groupBy({
        by: ['rating'],
        where,
        _count: { _all: true },
      }),
    ]);
    const stars: Record<'1' | '2' | '3' | '4' | '5', number> = {
      '1': 0,
      '2': 0,
      '3': 0,
      '4': 0,
      '5': 0,
    };
    for (const row of byStar) {
      const key = String(row.rating) as keyof typeof stars;
      if (key in stars) stars[key] = row._count._all;
    }
    const average = all._avg.rating;
    return {
      average: average === null ? null : Math.round(average * 100) / 100,
      count: all._count._all,
      stars,
    };
  }

  /** Public (RR04): an active company's shown reviews and its average. */
  async listPublic(companyId: string, query: RatingListQueryDto) {
    const company = await this.prisma.transportCompany.findFirst({
      where: { id: companyId, status: CompanyStatus.ACTIVE },
      select: { id: true, name: true },
    });
    if (!company) throw new NotFoundException(COMPANY_NOT_FOUND);
    const page = await this.page(
      { companyId, hiddenAt: null, rating: query.rating },
      query,
      publicReview,
    );
    return {
      company,
      summary: await this.summaryOf(companyId),
      ...page,
    };
  }

  /** The company admin's reviews, hidden ones included and marked. */
  async listForCompany(companyId: string, query: RatingListQueryDto) {
    const page = await this.page(
      this.filters({ ...query, companyId }),
      query,
      companyReview,
    );
    return { summary: await this.summaryOf(companyId), ...page };
  }

  /** The super admin's reviews, of any company. */
  async listAll(query: RatingListQueryDto) {
    if (query.companyId && !isUUID(query.companyId)) {
      throw new BadRequestException('companyId must be a UUID.');
    }
    return this.page(this.filters(query), query, adminReview);
  }

  /** TC08: the company admin writes or replaces the public reply. */
  async respond(
    companyId: string | null | undefined,
    userId: string,
    id: string,
    dto: RespondToRatingDto,
  ) {
    const updated = await this.prisma.companyRating.updateMany({
      where: { id, companyId: companyId ?? '' },
      data: {
        response: dto.response,
        respondedAt: new Date(),
        respondedById: userId,
      },
    });
    if (updated.count !== 1) throw new NotFoundException(REVIEW_NOT_FOUND);
    return companyReview(await this.findReview(id));
  }

  /** The super admin hides an abusive review (or changes the reason). */
  async hide(actor: UserRef, id: string, dto: HideRatingDto) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.companyRating.updateManyAndReturn({
        where: { id },
        data: {
          hiddenAt: new Date(),
          hiddenById: userIdOf(actor),
          hiddenReason: dto.reason,
        },
        select: { companyId: true },
      });
      if (rows.length === 1) {
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'rating.hidden',
          entityType: 'rating',
          entityId: id,
          companyId: rows[0].companyId,
        });
      }
      return { count: rows.length };
    });
    if (updated.count !== 1) throw new NotFoundException(REVIEW_NOT_FOUND);
    return adminReview(await this.findReview(id));
  }

  /** Shows a hidden review again; nothing changes for a shown one. */
  async unhide(id: string, actor?: ActorRef) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.companyRating.updateManyAndReturn({
        where: { id },
        data: { hiddenAt: null, hiddenById: null, hiddenReason: null },
        select: { companyId: true },
      });
      if (rows.length === 1) {
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'rating.unhidden',
          entityType: 'rating',
          entityId: id,
          companyId: rows[0].companyId,
        });
      }
      return { count: rows.length };
    });
    if (updated.count !== 1) throw new NotFoundException(REVIEW_NOT_FOUND);
    return adminReview(await this.findReview(id));
  }

  private filters(query: RatingListQueryDto): Prisma.CompanyRatingWhereInput {
    const search = query.search?.trim();
    return {
      companyId: query.companyId || undefined,
      rating: query.rating,
      hiddenAt:
        query.hidden === undefined
          ? undefined
          : query.hidden
            ? { not: null }
            : null,
      ...(search
        ? {
            OR: [
              { comment: { contains: search, mode: 'insensitive' } },
              { passengerName: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
  }

  private async page<T>(
    where: Prisma.CompanyRatingWhereInput,
    query: RatingListQueryDto,
    shape: (row: ReviewRow) => T,
  ) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const [rows, total] = await Promise.all([
      this.prisma.companyRating.findMany({
        where,
        select: reviewSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.companyRating.count({ where }),
    ]);
    return buildPaginatedResponse(rows.map(shape), total, page, limit);
  }

  private async findReview(id: string): Promise<ReviewRow> {
    const row = await this.prisma.companyRating.findUnique({
      where: { id },
      select: reviewSelect,
    });
    if (!row) throw new NotFoundException(REVIEW_NOT_FOUND);
    return row;
  }
}
