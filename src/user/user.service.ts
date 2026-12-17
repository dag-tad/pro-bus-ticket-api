import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { CreateUserDTO } from '../dto/create-user.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { generateOtp } from 'src/auth/auth.service';
import { sendSMS } from 'src/util/send-message';
import { UpdateUserDTO } from 'src/dto/update-user.dto ';
import { ROLE } from 'src/enums/role.enum';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import { Gender, Realm, Role } from 'src/generated/prisma/enums';
import {
  UserCompanyDetail,
  UserPublicRow,
  toUserCompanyDetail,
  userCompanySelect,
  userPublicSelect,
} from 'src/prisma/selects';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';

export type UserListItem = UserPublicRow & {
  createdBy: UserPublicRow | null;
};

/** What TypeORM's `repository.update` returned; the API still returns this shape. */
export interface UpdateResultResponse {
  generatedMaps: never[];
  raw: never[];
  affected: number;
}

const USER_SORT_FIELDS = [
  'createdAt',
  'updatedAt',
  'firstName',
  'lastName',
  'email',
  'phone',
  'role',
  'realm',
  'enabled',
] as const;

/**
 * Company admins belong to a company; super admins never do (user decision,
 * 2026-12-17). Checked wherever a role or company is assigned.
 */
export function assertAdminCompanyRule(
  role: string | undefined | null,
  companyId: string | undefined | null,
): void {
  if (role === (ROLE.COMPANY_ADMIN as string) && !companyId) {
    throw new BadRequestException('A company admin must belong to a company.');
  }
  if (role === (ROLE.SUPER_ADMIN as string) && companyId) {
    throw new BadRequestException(
      'A super admin must not belong to a company.',
    );
  }
}

/** The columns an update may change: UpdateUserDTO's fields (TypeORM spread the DTO). */
function userUpdateData(data: UpdateUserDTO): Prisma.UserUncheckedUpdateInput {
  return {
    firstName: data.firstName,
    lastName: data.lastName,
    email: data.email,
    phone: data.phone,
    password: data.password,
    fanNumber: data.fanNumber,
    gender: data.gender as string as Gender | undefined,
    role: data.role as string as Role | undefined,
    realm: data.realm as string as Realm | undefined,
  };
}

@Injectable()
export class UserService {
  constructor(private readonly prisma: PrismaService) {}

  async createUser({
    createdById,
    companyId,
    data,
  }: {
    createdById: string;
    companyId: string;
    data: CreateUserDTO;
  }): Promise<UserPublicRow> {
    assertAdminCompanyRule(data.role, companyId);

    const existingUser = await this.prisma.user.findUnique({
      where: { phone: data.phone },
      select: { id: true },
    });

    if (existingUser) {
      throw new BadRequestException(
        `User with phone number ${data.phone} already exist.`,
      );
    }

    const salt = await bcrypt.genSalt();
    const otp = generateOtp();

    const hashedPassword = await bcrypt.hash(otp.toString(), salt);

    const passwordHistory = [hashedPassword].slice(
      0,
      parseInt(process.env.MAX_PASSWORD_HISTORY || '7'),
    );

    const user = await this.prisma.user.create({
      data: {
        companyId,
        firstName: data.firstName,
        lastName: data.lastName,
        phone: data.phone,
        email: data.email,
        role: data.role as string as Role,
        realm: data.realm as string as Realm,
        createdById,
        createdAt: new Date(),
        password: hashedPassword,
        passwordHistory,
        enabled: true,
        gender: data.gender as string as Gender | undefined,
      },
      select: userPublicSelect,
    });

    void sendSMS(
      user.phone,
      `Dear ${user.firstName} ${user.lastName}. Your password is ${otp.toString()}. Please login to our system and change your password before doing anything. `,
    );

    return user;
  }

  /**
   * Kept as in TypeORM: `id` (from the URL) is only checked for existence and the
   * update applies to `data.id` (from the body); a password in the body is stored
   * as given. Both are reported in PRISMA_MIGRATION_PLAN.md (step 4d).
   */
  async updateateUser({
    id,
    data,
  }: {
    id: string;
    data: UpdateUserDTO;
  }): Promise<UpdateResultResponse> {
    const existingUser = await this.prisma.user.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!existingUser || !data.id) {
      throw new BadRequestException(`User not found.`);
    }

    if (data.role) {
      const target = await this.prisma.user.findUnique({
        where: { id: data.id },
        select: { companyId: true },
      });
      if (target) assertAdminCompanyRule(data.role, target.companyId);
    }

    const { count } = await this.prisma.user.updateMany({
      where: { id: data.id },
      data: { ...userUpdateData(data), updatedAt: new Date() },
    });

    return { generatedMaps: [], raw: [], affected: count };
  }

  async updateUserStatus(
    userId: string,
    updatedById: string,
  ): Promise<UpdateResultResponse> {
    void updatedById;
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { enabled: true },
    });

    if (!user) {
      throw new BadRequestException(`User not found.`);
    }

    const { count } = await this.prisma.user.updateMany({
      where: { id: userId },
      data: { enabled: !user.enabled },
    });

    return { generatedMaps: [], raw: [], affected: count };
  }

  async findOneByPhone(phone: string): Promise<UserPublicRow> {
    const user = await this.prisma.user.findUnique({
      where: { phone },
      select: userPublicSelect,
    });

    if (!user) {
      throw new NotFoundException('Could not find user');
    }

    return user;
  }

  async findAll(_data: {
    options?: PaginationDto;
    companyId?: string;
  }): Promise<PaginatedResponse<UserListItem>> {
    const { options, companyId } = _data;
    const page = options?.page || 1;
    const limit = options?.limit || 10;
    const search = options?.search;

    const orderBy = resolveSort(
      options?.sortBy,
      options?.sortOrder,
      USER_SORT_FIELDS,
      'createdAt',
    );

    // The search is grouped, so a company filter applies to both name matches
    // (TypeORM's `a OR b AND c` let a search reach other companies' users).
    const where: Prisma.UserWhereInput = {
      AND: [
        search
          ? {
              OR: [
                { firstName: { contains: search, mode: 'insensitive' } },
                { lastName: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {},
        companyId ? { companyId } : {},
      ],
    };

    const [data, totalItems] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          ...userPublicSelect,
          createdBy: { select: userPublicSelect },
        },
        orderBy: [orderBy, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.user.count({ where }),
    ]);

    return buildPaginatedResponse(data, totalItems, page, limit);
  }

  async countUsers(companyId?: string): Promise<number> {
    return await this.prisma.user.count({ where: { companyId } });
  }

  async getUserDetail(id: string): Promise<UserCompanyDetail> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: userCompanySelect,
    });

    if (!user) {
      throw new NotFoundException(`User with id = ${id} not found.`);
    }

    return toUserCompanyDetail(user, false);
  }

  async getUserByPhone(
    phone: string,
    companyId: string,
  ): Promise<UserCompanyDetail> {
    // TypeORM compared `companyId = NULL` when no company was given: no match.
    const user =
      typeof companyId === 'string' && companyId
        ? await this.prisma.user.findFirst({
            where: { phone, companyId },
            select: userCompanySelect,
          })
        : null;

    if (!user) {
      throw new NotFoundException(`User with id = ${phone} not found.`);
    }

    return toUserCompanyDetail(user, true);
  }
}
