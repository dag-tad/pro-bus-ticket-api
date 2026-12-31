import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { recordAudit } from 'src/audit/audit-log';
import { UpdateProfileDto } from 'src/dto/update-profile.dto';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';

const NOT_FOUND = 'Your account was not found.';

const FIELDS = {
  id: true,
  firstName: true,
  lastName: true,
  phone: true,
  email: true,
  nationalId: true,
  city: true,
  enabled: true,
  realm: true,
  createdAt: true,
  lastLogin: true,
} satisfies Prisma.UserSelect;

export type PassengerProfile = {
  id: string;
  firstName: string;
  lastName: string;
  phone: string;
  email: string | null;
  nationalId: string | null;
  city: string | null;
  status: 'active' | 'inactive';
  memberSince: Date;
  lastLogin: Date | null;
  /** "Book for myself" bookings whose trip is completed (decision 2026-12-31). */
  completedTrips: number;
};

/**
 * The passenger profile page (decisions 2026-12-31): a signed-in passenger
 * reads and edits their own account only (the id comes from the session).
 * The phone is the sign-in ID and stays read-only here.
 */
@Injectable()
export class PassengerProfileService {
  constructor(private prisma: PrismaService) {}

  async get(userId: string): Promise<PassengerProfile> {
    const [user, completedTrips] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: FIELDS }),
      this.prisma.booking.count({
        where: { bookerId: userId, bookingType: 'self', status: 'completed' },
      }),
    ]);
    if (!user) throw new NotFoundException(NOT_FOUND);
    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      phone: user.phone,
      email: user.email,
      nationalId: user.nationalId,
      city: user.city,
      status: user.enabled ? 'active' : 'inactive',
      memberSince: user.createdAt,
      lastLogin: user.lastLogin,
      completedTrips,
    };
  }

  async update(
    actor: { userId: string; role?: string | null },
    dto: UpdateProfileDto,
  ): Promise<PassengerProfile> {
    const data: Prisma.UserUpdateManyMutationInput = {};
    if (dto.firstName !== undefined) data.firstName = dto.firstName;
    if (dto.lastName !== undefined) data.lastName = dto.lastName;
    if (dto.email !== undefined) data.email = dto.email;
    if (dto.nationalId !== undefined) data.nationalId = dto.nationalId;
    if (dto.city !== undefined) data.city = dto.city;
    const fields = Object.keys(data).sort();
    if (fields.length === 0) {
      throw new BadRequestException('Nothing to change.');
    }

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.user.updateMany({
        where: { id: actor.userId },
        data: { ...data, updatedAt: new Date() },
      });
      if (count === 0) throw new NotFoundException(NOT_FOUND);
      // Which fields changed, never their values (personal data).
      await recordAudit(tx, {
        actor,
        action: 'user.updated',
        entityType: 'user',
        entityId: actor.userId,
        details: { fields, self: true },
      });
    });
    return this.get(actor.userId);
  }
}
