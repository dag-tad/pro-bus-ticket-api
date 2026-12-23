import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from 'src/generated/prisma/client';
import {
  BookingStatus,
  NotificationKind,
  NotificationStatus,
  Realm,
} from 'src/generated/prisma/enums';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  ETHIOPIAN_MOBILE,
  normalizeEthiopianPhone,
  phoneSpellings,
} from 'src/common/ethiopian-phone';
import { ethiopianDayFrom, ethiopianDayRange } from 'src/common/ethiopian-time';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { PaginationDto } from 'src/dto/pagination.dto';
import {
  CreateBroadcastDto,
  NotificationQueryDto,
} from 'src/dto/notification.dto';
import { SEND_LEASE_MS, deliver } from './outbox';
import {
  auditActor,
  type ActorRef,
  recordAudit,
  type UserRef,
  userIdOf,
} from 'src/audit/audit-log';

const NOTIFICATION_FIELDS = {
  id: true,
  kind: true,
  phone: true,
  message: true,
  status: true,
  attempts: true,
  nextAttemptAt: true,
  lastError: true,
  sentAt: true,
  bookingId: true,
  tripId: true,
  broadcastId: true,
  createdAt: true,
} satisfies Prisma.NotificationSelect;

const PAID = [BookingStatus.confirmed, BookingStatus.completed];
/** Rows written per statement when a broadcast is queued. */
const BROADCAST_CHUNK = 1000;

/**
 * F44 (CLAUDE.md §7.6, AD07; decisions 2026-12-21): the super admin's view of
 * the SMS the platform sends, resending a failed one, and broadcasts. Message
 * texts are never logged.
 */
@Injectable()
export class NotificationService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: NotificationQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const where: Prisma.NotificationWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.bookingId ? { bookingId: query.bookingId } : {}),
      ...(query.tripId ? { tripId: query.tripId } : {}),
      ...(query.broadcastId ? { broadcastId: query.broadcastId } : {}),
      ...(query.phone?.trim()
        ? { phone: { in: phoneSpellings(query.phone) } }
        : {}),
    };
    const [data, totalItems] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        select: NOTIFICATION_FIELDS,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.notification.count({ where }),
    ]);
    return buildPaginatedResponse(data, totalItems, page, limit);
  }

  /**
   * A failed message is sent again now, with a new round of attempts. Codes
   * and passwords are never resent (their text is not stored).
   */
  async resend(id: string, actor?: ActorRef) {
    const row = await this.prisma.notification.findUnique({
      where: { id },
      select: { status: true, message: true },
    });
    if (!row) throw new NotFoundException('Message not found.');
    if (row.message === null) {
      throw new ConflictException(
        'One-time codes and passwords are never resent; the user can ask for a new one.',
      );
    }
    if (row.status !== NotificationStatus.failed) {
      throw new ConflictException('Only a failed message can be resent.');
    }
    const claimed = await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.notification.updateManyAndReturn({
        where: { id, status: NotificationStatus.failed },
        data: {
          status: NotificationStatus.pending,
          attempts: 0,
          lastError: null,
          nextAttemptAt: new Date(Date.now() + SEND_LEASE_MS),
        },
        select: { id: true, phone: true, message: true, attempts: true },
      });
      if (row) {
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'notification.resent',
          entityType: 'notification',
          entityId: id,
        });
      }
      return row;
    });
    if (!claimed) {
      throw new ConflictException('Only a failed message can be resent.');
    }
    await deliver(this.prisma, [
      { ...claimed, message: claimed.message as string },
    ]);
    return this.prisma.notification.findUniqueOrThrow({
      where: { id },
      select: NOTIFICATION_FIELDS,
    });
  }

  /**
   * Records the broadcast and one message per distinct mobile number of its
   * audience; the scheduler sends them (retrying like any other message).
   */
  async broadcast(actor: UserRef, dto: CreateBroadcastDto) {
    const actorId = userIdOf(actor);
    const message = dto.message?.trim();
    if (!message) throw new BadRequestException('message must not be empty.');

    const target = await this.audience(dto);
    const phones = [
      ...new Set(
        target.phones
          .filter((p): p is string => !!p?.trim())
          .map((p) => normalizeEthiopianPhone(p))
          .filter((p) => ETHIOPIAN_MOBILE.test(p)),
      ),
    ];
    if (phones.length === 0) {
      throw new BadRequestException('No one to send to.');
    }

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const broadcast = await tx.broadcast.create({
        data: {
          segment: dto.segment,
          message,
          tripId: target.tripId,
          companyId: target.companyId,
          fromDate: target.fromDate,
          toDate: target.toDate,
          recipientCount: phones.length,
          createdById: actorId,
        },
        select: {
          id: true,
          segment: true,
          tripId: true,
          companyId: true,
          fromDate: true,
          toDate: true,
          recipientCount: true,
          createdAt: true,
        },
      });
      for (let i = 0; i < phones.length; i += BROADCAST_CHUNK) {
        await tx.notification.createMany({
          data: phones.slice(i, i + BROADCAST_CHUNK).map((phone) => ({
            kind: NotificationKind.broadcast,
            phone,
            message,
            broadcastId: broadcast.id,
            tripId: target.tripId,
            status: NotificationStatus.pending,
            nextAttemptAt: now,
          })),
        });
      }
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'broadcast.sent',
        entityType: 'broadcast',
        entityId: broadcast.id,
        companyId: target.companyId,
        details: {
          segment: dto.segment,
          recipients: phones.length,
          tripId: target.tripId ?? undefined,
        },
      });
      return broadcast;
    });
  }

  /** Broadcasts, newest first, with how many of their messages were sent. */
  async listBroadcasts(options: PaginationDto) {
    const page = options.page ?? 1;
    const limit = options.limit ?? 10;
    const [rows, totalItems] = await Promise.all([
      this.prisma.broadcast.findMany({
        select: {
          id: true,
          segment: true,
          message: true,
          tripId: true,
          companyId: true,
          fromDate: true,
          toDate: true,
          recipientCount: true,
          createdById: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.broadcast.count(),
    ]);
    const counts = rows.length
      ? await this.prisma.notification.groupBy({
          by: ['broadcastId', 'status'],
          where: { broadcastId: { in: rows.map((r) => r.id) } },
          _count: { _all: true },
        })
      : [];
    const data = rows.map((row) => {
      const of = (status: NotificationStatus) =>
        counts.find((c) => c.broadcastId === row.id && c.status === status)
          ?._count._all ?? 0;
      return {
        ...row,
        sent: of(NotificationStatus.sent),
        pending: of(NotificationStatus.pending),
        failed: of(NotificationStatus.failed),
      };
    });
    return buildPaginatedResponse(data, totalItems, page, limit);
  }

  /** The audience's phone numbers (unnormalized) and what defines it. */
  private async audience(dto: CreateBroadcastDto): Promise<{
    phones: (string | null)[];
    tripId: string | null;
    companyId: string | null;
    fromDate: string | null;
    toDate: string | null;
  }> {
    const none = {
      tripId: null,
      companyId: null,
      fromDate: null,
      toDate: null,
    };
    switch (dto.segment) {
      case 'all_passengers': {
        const users = await this.prisma.user.findMany({
          where: {
            enabled: true,
            realm: { in: [Realm.PASSANGER, Realm.PROXY_BOOKER] },
          },
          select: { phone: true },
        });
        return { ...none, phones: users.map((u) => u.phone) };
      }
      case 'trip_passengers': {
        if (!dto.tripId) {
          throw new BadRequestException(
            'tripId is required for trip_passengers.',
          );
        }
        const trip = await this.prisma.trip.findUnique({
          where: { id: dto.tripId },
          select: { id: true },
        });
        if (!trip) throw new NotFoundException('Trip not found.');
        const seats = await this.prisma.bookingPassenger.findMany({
          where: {
            tripId: trip.id,
            cancelledAt: null,
            booking: { status: { in: PAID } },
          },
          select: {
            passenger: { select: { phoneNumber: true } },
            booking: { select: { contactPhone: true } },
          },
        });
        return {
          ...none,
          tripId: trip.id,
          phones: seats.map(
            (s) => s.passenger.phoneNumber?.trim() || s.booking.contactPhone,
          ),
        };
      }
      case 'company_customers': {
        if (!dto.companyId) {
          throw new BadRequestException(
            'companyId is required for company_customers.',
          );
        }
        await this.assertCompany(dto.companyId);
        const fromDate = dto.from ? ethiopianDayFrom(dto.from) : null;
        const toDate = dto.to ? ethiopianDayFrom(dto.to) : null;
        if ((dto.from && !fromDate) || (dto.to && !toDate)) {
          throw new BadRequestException('from and to must be real dates.');
        }
        if (fromDate && toDate && fromDate > toDate) {
          throw new BadRequestException('from must not be after to.');
        }
        const departure: Prisma.DateTimeFilter = {};
        if (fromDate) departure.gte = ethiopianDayRange(fromDate).gte;
        if (toDate) departure.lte = ethiopianDayRange(toDate).lte;
        const bookings = await this.prisma.booking.findMany({
          where: {
            status: { in: PAID },
            trip: {
              companyId: dto.companyId,
              ...(fromDate || toDate ? { departureTime: departure } : {}),
            },
          },
          select: { contactPhone: true },
        });
        return {
          tripId: null,
          companyId: dto.companyId,
          fromDate,
          toDate,
          phones: bookings.map((b) => b.contactPhone),
        };
      }
      case 'company_staff': {
        if (dto.companyId) await this.assertCompany(dto.companyId);
        const users = await this.prisma.user.findMany({
          where: {
            enabled: true,
            realm: Realm.TRANSPORT_COMPANY,
            ...(dto.companyId
              ? { companyId: dto.companyId }
              : { companyId: { not: null } }),
          },
          select: { phone: true },
        });
        return {
          ...none,
          companyId: dto.companyId ?? null,
          phones: users.map((u) => u.phone),
        };
      }
      default:
        throw new BadRequestException('Unknown audience.');
    }
  }

  private async assertCompany(id: string): Promise<void> {
    const company = await this.prisma.transportCompany.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!company) throw new NotFoundException('Transport company not found.');
  }
}
