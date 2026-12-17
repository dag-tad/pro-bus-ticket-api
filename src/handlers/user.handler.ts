import { BadRequestException, Injectable } from '@nestjs/common';
import { CreateUserDTO } from 'src/dto/create-user.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';

@Injectable()
export class UserHandler {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Ported as it was: no role or realm is set, and both columns are required, so
   * creating a new user fails. Nothing calls this handler (see PRISMA_MIGRATION_PLAN.md,
   * step 4d).
   */
  async create(data: CreateUserDTO) {
    try {
      const existingUser = await this.prisma.user.findUnique({
        where: { phone: data.phone },
        select: { id: true },
      });
      if (existingUser) {
        throw new BadRequestException({ message: '' });
      }

      await this.prisma.user.create({
        data: {
          firstName: data.firstName,
          lastName: data.lastName,
          email: data.email,
          phone: data.phone,
          fanNumber: data.fanNumber,
          passwordHistory: [],
          createdAt: new Date(),
          passwordSet: false,
        } as unknown as Prisma.UserUncheckedCreateInput,
      });
    } catch (error) {
      console.log(error);
      throw error;
    }
  }
}
