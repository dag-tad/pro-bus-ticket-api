import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/redis/redis.provider';
import * as bcrypt from 'bcrypt';
import { CreateUserDTO } from '../dto/create-user.dto';
import { PaginationDto } from 'src/dto/pagination.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { generateOtp } from 'src/auth/auth.service';
import { sendAndLog } from 'src/notification/outbox';
import { UpdateUserDTO } from 'src/dto/update-user.dto';
import { ROLE } from 'src/enums/role.enum';
import { REALM } from 'src/enums/realm.enum';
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
import { recordAudit } from 'src/audit/audit-log';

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

/** The signed-in user, as the JWT strategy puts it on the request. */
export interface UserActor {
  userId: string;
  role?: string | null;
  realm?: string | null;
  companyId?: string | null;
}

/** Roles of a transport company's staff; they live in the TRANSPORT_COMPANY realm. */
const COMPANY_ROLES: ReadonlySet<string> = new Set<string>([
  ROLE.COMPANY_ADMIN,
  ROLE.TRANSPORT_COMPANY_MANAGER,
  ROLE.DISPACHER,
  ROLE.DRIVER,
  ROLE.CONDUCTOR,
  ROLE.CHECKER,
  ROLE.MAKER,
  ROLE.SALES,
]);

/** A super admin, in the SYSTEM realm. */
function isSuperAdminActor(actor: UserActor): boolean {
  return (
    actor.role === (ROLE.SUPER_ADMIN as string) &&
    actor.realm === (REALM.SYSTEM as string)
  );
}

/** A company admin of a company, in the TRANSPORT_COMPANY realm. */
function isCompanyAdminActor(actor: UserActor): boolean {
  return (
    actor.role === (ROLE.COMPANY_ADMIN as string) &&
    actor.realm === (REALM.TRANSPORT_COMPANY as string) &&
    !!actor.companyId
  );
}

/**
 * Who may create which user (audit F10; user decision 2026-12-17). Returns the
 * company the new user belongs to (null for a super admin).
 * - Role and realm are required and must match: SUPER_ADMIN in SYSTEM, company
 *   roles in TRANSPORT_COMPANY. Passengers and proxy bookers are not created here.
 * - A super admin (SYSTEM realm) creates super admins (no company) or company
 *   staff, company admins included, for the company given in the request.
 * - A company admin (TRANSPORT_COMPANY realm) creates company staff, other
 *   company admins included, in their own company only.
 * - Anyone else, including a SYSTEM-realm COMPANY_ADMIN, may not create users.
 */
export function newUserCompanyId(
  actor: UserActor,
  data: Pick<CreateUserDTO, 'role' | 'realm' | 'companyId'>,
): string | null {
  const role = data.role as string | undefined;
  const realm = data.realm as string | undefined;
  if (!role || !realm) {
    throw new BadRequestException('Role and realm are required.');
  }
  const isSuperAdmin = role === (ROLE.SUPER_ADMIN as string);
  if (!isSuperAdmin && !COMPANY_ROLES.has(role)) {
    throw new BadRequestException(
      `Users with role ${role} cannot be created here.`,
    );
  }

  const actorIsSuperAdmin = isSuperAdminActor(actor);
  const actorIsCompanyAdmin = isCompanyAdminActor(actor);
  if (!actorIsSuperAdmin && !actorIsCompanyAdmin) {
    throw new ForbiddenException('You are not allowed to create users.');
  }
  if (isSuperAdmin && !actorIsSuperAdmin) {
    throw new ForbiddenException(
      'Only a super admin can create a super admin.',
    );
  }

  const expectedRealm = isSuperAdmin ? REALM.SYSTEM : REALM.TRANSPORT_COMPANY;
  if (realm !== (expectedRealm as string)) {
    throw new BadRequestException(
      `A user with role ${role} must be in the ${expectedRealm} realm.`,
    );
  }

  if (actorIsCompanyAdmin) {
    if (data.companyId && data.companyId !== actor.companyId) {
      throw new ForbiddenException(
        'A company admin can only add users to their own company.',
      );
    }
    return actor.companyId!;
  }

  const companyId = data.companyId || null;
  assertAdminCompanyRule(role, companyId);
  if (!isSuperAdmin && !companyId) {
    throw new BadRequestException(
      'Choose the company the new user belongs to.',
    );
  }
  return companyId;
}

/**
 * Who may edit which user (audit F11; user decisions 2026-12-17): a super admin
 * any user; a company admin the users of their own company; nobody else (403).
 * A user out of reach gets the same "not found" as an unknown id.
 */
function assertCanEditUser(
  actor: UserActor,
  target: { companyId: string | null; role: string } | null,
): asserts target is { companyId: string | null; role: string } {
  if (!userInReach(actor, target, 'edit')) {
    throw new BadRequestException(`User not found.`);
  }
}

/**
 * Whether the actor may see or manage the user (F11, F16): a super admin any
 * user; a company admin the users of their own company, never a super admin.
 * Anyone else gets 403. Callers answer "not found" when this is false, so a
 * user out of reach looks the same as an unknown id.
 */
function userInReach(
  actor: UserActor,
  target: { companyId: string | null; role: string } | null,
  action: 'edit' | 'view',
): boolean {
  const actorIsSuperAdmin = isSuperAdminActor(actor);
  if (!actorIsSuperAdmin && !isCompanyAdminActor(actor)) {
    throw new ForbiddenException(`You are not allowed to ${action} users.`);
  }
  return (
    !!target &&
    (actorIsSuperAdmin ||
      (target.companyId === actor.companyId &&
        target.role !== (ROLE.SUPER_ADMIN as string)))
  );
}

/** Redis keys of a user's session (see AuthService). */
const sessionKeys = (userId: string) => [
  `auth:refreshToken:user:${userId}`,
  `auth:accessToken:user:${userId}`,
  `auth:otp:user:${userId}`,
];

/**
 * A role changes only within its realm (F11): company roles among themselves;
 * a super admin stays a super admin. Realm and company are never edited.
 */
function assertRoleChange(currentRole: string, newRole: string): void {
  if (newRole === currentRole) return;
  if (!COMPANY_ROLES.has(currentRole) || !COMPANY_ROLES.has(newRole)) {
    throw new BadRequestException(
      `The role ${currentRole} cannot be changed to ${newRole}; a role can only change within its realm.`,
    );
  }
}

/**
 * The columns an edit may change (F11): name, email, phone, gender and role.
 * Password, fanNumber, realm and company are not editable here; passwords
 * change only through change-password and reset-password.
 */
function userUpdateData(data: UpdateUserDTO): Prisma.UserUncheckedUpdateInput {
  return {
    firstName: data.firstName,
    lastName: data.lastName,
    email: data.email,
    phone: data.phone,
    gender: data.gender as string as Gender | undefined,
    role: data.role as string as Role | undefined,
  };
}

@Injectable()
export class UserService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async createUser({
    actor,
    data,
  }: {
    actor: UserActor;
    data: CreateUserDTO;
  }): Promise<UserPublicRow> {
    const companyId = newUserCompanyId(actor, data);
    const createdById = actor.userId;

    if (companyId) {
      const company = await this.prisma.transportCompany.findUnique({
        where: { id: companyId },
        select: { id: true },
      });
      if (!company) {
        throw new NotFoundException('The selected company was not found.');
      }
    }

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

    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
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
      await recordAudit(tx, {
        actor,
        action: 'user.created',
        entityType: 'user',
        entityId: created.id,
        companyId,
        details: { role: data.role, realm: data.realm },
      });
      return created;
    });

    // F44: recorded without the password.
    void sendAndLog(
      this.prisma,
      'password',
      user.phone,
      `Dear ${user.firstName} ${user.lastName}. Your password is ${otp.toString()}. Please login to our system and change your password before doing anything. `,
    );

    return user;
  }

  /**
   * Edits the user named in the URL (F11). The body `id`, which the edit form
   * also sends, must name the same user.
   */
  async updateateUser({
    actor,
    id,
    data,
  }: {
    actor: UserActor;
    id: string;
    data: UpdateUserDTO;
  }): Promise<UpdateResultResponse> {
    if (data.id && data.id !== id) {
      throw new BadRequestException(
        'The user id in the request body does not match the URL.',
      );
    }

    const target = await this.prisma.user.findUnique({
      where: { id },
      select: { companyId: true, role: true },
    });
    assertCanEditUser(actor, target);

    if (data.role) {
      assertRoleChange(target.role, data.role);
      assertAdminCompanyRule(data.role, target.companyId);
    }

    const changes = userUpdateData(data);
    const count = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.updateMany({
        where: { id },
        data: { ...changes, updatedAt: new Date() },
      });
      if (updated.count > 0) {
        await recordAudit(tx, {
          actor,
          action: 'user.updated',
          entityType: 'user',
          entityId: id,
          companyId: target.companyId,
          details: {
            fields: Object.keys(changes).sort(),
            role: data.role ? data.role : undefined,
          },
        });
      }
      return updated.count;
    });

    return { generatedMaps: [], raw: [], affected: count };
  }

  /**
   * Enables or disables a user (audit F16; user decisions 2026-12-18): same
   * reach as edit, never your own account. Disabling ends the user's sessions
   * (refresh token, stored access token and login code are deleted).
   */
  async updateUserStatus(
    actor: UserActor,
    userId: string,
  ): Promise<UpdateResultResponse> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { enabled: true, companyId: true, role: true },
    });

    assertCanEditUser(actor, user);
    if (userId === actor.userId) {
      throw new BadRequestException(
        'You cannot change the status of your own account.',
      );
    }

    const count = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.updateMany({
        where: { id: userId },
        data: { enabled: !user.enabled },
      });
      if (updated.count > 0) {
        await recordAudit(tx, {
          actor,
          action: 'user.status_changed',
          entityType: 'user',
          entityId: userId,
          companyId: user.companyId,
          details: { enabled: !user.enabled },
        });
      }
      return updated.count;
    });

    if (count > 0 && user.enabled) {
      await this.redis.del(...sessionKeys(userId));
    }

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

  /** Same reach as edit (F16): out of reach is the same 404 as unknown. */
  async getUserDetail(
    actor: UserActor,
    id: string,
  ): Promise<UserCompanyDetail> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: userCompanySelect,
    });

    if (!userInReach(actor, user, 'view') || !user) {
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
