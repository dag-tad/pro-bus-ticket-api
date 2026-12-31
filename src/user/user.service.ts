import {
  BadRequestException,
  ConflictException,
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
import { endAllSessions } from 'src/auth/sessions';
import { sendAndLog } from 'src/notification/outbox';
import { UpdateUserDTO } from 'src/dto/update-user.dto';
import { ROLE } from 'src/enums/role.enum';
import { REALM } from 'src/enums/realm.enum';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import {
  DriverStatus as DbDriverStatus,
  Gender,
  Realm,
  Role,
} from 'src/generated/prisma/enums';
import { DriverStatus } from 'src/enums/driver-status.enum';
import { DriverLicenseDTO } from 'src/dto/driver-license.dto';
import { StaffListQueryDto, StaffStatus } from 'src/dto/staff-list-query.dto';
import { StaffAssignment, staffAssignment } from './staff-assignment';
import { twoStepRequired } from 'src/auth/two-step';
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
 * The roles a company admin gives the staff they add (user decision
 * 2026-12-26). The other company roles stay valid for existing users.
 */
export const COMPANY_CREATABLE_ROLES: readonly string[] = [
  ROLE.COMPANY_ADMIN,
  ROLE.DRIVER,
  ROLE.CONDUCTOR,
  ROLE.SALES,
];

/**
 * Who may create which user (audit F10; user decisions 2026-12-17 and
 * 2026-12-26). Returns the company the new user belongs to.
 * - Role and realm are required and must match: SUPER_ADMIN in SYSTEM, company
 *   roles in TRANSPORT_COMPANY. Passengers and proxy bookers are not created here.
 * - A super admin creates super admins only. Their users never have a company
 *   (null); company staff are added by their company's admin.
 * - A company admin creates company admins, drivers, conductors and sales
 *   staff in their own company only.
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
  if (!isSuperAdmin && !COMPANY_CREATABLE_ROLES.includes(role)) {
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

  // The actor is a super admin.
  if (!isSuperAdmin) {
    throw new BadRequestException(
      "A super admin creates super admins only; company staff are added by their company's admin.",
    );
  }
  assertAdminCompanyRule(role, data.companyId || null);
  return null;
}

/** Calendar-day order of a licence's dates. */
function assertLicenseDates(issuedOn: Date, expiresOn: Date): void {
  if (expiresOn.getTime() <= issuedOn.getTime()) {
    throw new BadRequestException(
      'The licence expiry date must be after its issue date.',
    );
  }
}

/**
 * A unique-key clash while writing a user and their driver record. Phone and
 * licence are checked beforehand, so this is a race with another request: the
 * phone key (UQ_a000cca6…) or else the licence number, the driver's only other
 * unique column that can clash.
 */
function uniqueClash(error: unknown): 'phone' | 'license' | null {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2002'
  ) {
    return null;
  }
  const meta = JSON.stringify(error.meta ?? {});
  return meta.includes('phone') || meta.includes('UQ_a000cca6')
    ? 'phone'
    : 'license';
}

const LICENSE_TAKEN = 'Another driver already has this licence number.';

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
  // A driver has a driver record (licence, bus, trips): it is not added or
  // dropped by a role edit (2026-12-26).
  if (
    currentRole === (ROLE.DRIVER as string) ||
    newRole === (ROLE.DRIVER as string)
  ) {
    throw new BadRequestException(
      'A role edit cannot make a user a driver or stop them being one; create the driver as a new user instead.',
    );
  }
  if (!COMPANY_CREATABLE_ROLES.includes(newRole)) {
    throw new BadRequestException(
      `Users cannot be given the role ${newRole} here.`,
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
    enable2FA: data.enable2FA,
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
    const isDriver = data.role === ROLE.DRIVER;
    if (isDriver && !data.driver) {
      throw new BadRequestException(
        'A driver needs their licence: number, class, issue and expiry dates.',
      );
    }
    if (!isDriver && data.driver) {
      throw new BadRequestException('Only a driver has licence details.');
    }
    if (data.driver) {
      assertLicenseDates(data.driver.issuedOn, data.driver.expiresOn);
      const taken = await this.prisma.driver.findUnique({
        where: { licenseNumber: data.driver.licenseNumber },
        select: { id: true },
      });
      if (taken) throw new ConflictException(LICENSE_TAKEN);
    }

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

    const write = () =>
      this.prisma.$transaction(async (tx) => {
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
            // Always on for sales people (two-step.ts).
            enable2FA: twoStepRequired(data.role) || (data.enable2FA ?? false),
            gender: data.gender as string as Gender | undefined,
          },
          select: userPublicSelect,
        });
        if (data.driver && companyId) {
          // The driver record comes with the user, so a driver is never
          // left without a licence.
          await tx.driver.create({
            data: {
              userId: created.id,
              companyId,
              licenseNumber: data.driver.licenseNumber,
              licenseClass: data.driver.licenseClass,
              drivingLicensIssuedOn: data.driver.issuedOn,
              drivingLicenseExpresOn: data.driver.expiresOn,
              createdById,
            },
          });
        }
        await recordAudit(tx, {
          actor,
          action: 'user.created',
          entityType: 'user',
          entityId: created.id,
          companyId,
          details: {
            role: data.role,
            realm: data.realm,
            enable2FA:
              twoStepRequired(data.role) || data.enable2FA ? true : undefined,
          },
        });
        return created;
      });
    let user: UserPublicRow;
    try {
      user = await write();
    } catch (error) {
      const clash = uniqueClash(error);
      if (clash === 'license') throw new ConflictException(LICENSE_TAKEN);
      if (clash === 'phone') {
        throw new BadRequestException(
          `User with phone number ${data.phone} already exist.`,
        );
      }
      throw error;
    }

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

    // Another user's number would hit the unique key and answer 500.
    if (data.phone) {
      const other = await this.prisma.user.findFirst({
        where: { phone: data.phone, id: { not: id } },
        select: { id: true },
      });
      if (other) {
        throw new BadRequestException(
          `User with phone number ${data.phone} already exist.`,
        );
      }
    }

    const changes = userUpdateData(data);
    // A sales person keeps two-step sign-in on, also when made one by this edit.
    if (twoStepRequired(data.role ?? target.role)) changes.enable2FA = true;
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
      await endAllSessions(this.redis, userId);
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

  // ------------------------------------------------------------ users pages

  /** The users list, cards and filters. */
  async listStaff(
    actor: UserActor,
    query: StaffListQueryDto,
  ): Promise<PaginatedResponse<StaffRow>> {
    const page = query.page || 1;
    const limit = query.limit || 10;
    const orderBy = resolveSort(
      query.sortBy,
      query.sortOrder,
      USER_SORT_FIELDS,
      'createdAt',
    );
    const where: Prisma.UserWhereInput = {
      AND: [
        staffScope(actor),
        query.role ? { role: query.role as string as Role } : {},
        query.status ? staffStatusWhere(query.status) : {},
        staffSearchWhere(query.search),
      ],
    };
    const [rows, totalItems] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: staffRowSelect,
        orderBy: [orderBy, { id: 'asc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.user.count({ where }),
    ]);
    return buildPaginatedResponse(
      rows.map(toStaffRow),
      totalItems,
      page,
      limit,
    );
  }

  /** The four cards above the list, over everyone the actor manages. */
  async staffStats(actor: UserActor): Promise<StaffStats> {
    const scope = staffScope(actor);
    const count = (status: StaffStatus) =>
      this.prisma.user.count({
        where: { AND: [scope, staffStatusWhere(status)] },
      });
    const [byRole, active, inactive, onLeave, suspended] = await Promise.all([
      this.prisma.user.groupBy({
        by: ['role'],
        where: scope,
        _count: { _all: true },
      }),
      count('ACTIVE'),
      count('INACTIVE'),
      count('ON_LEAVE'),
      count('SUSPENDED'),
    ]);
    const roles: Record<string, number> = {};
    let total = 0;
    for (const row of byRole) {
      roles[row.role] = row._count._all;
      total += row._count._all;
    }
    return { total, active, inactive, onLeave, suspended, byRole: roles };
  }

  /**
   * One user's page: the account, who added them, and for crew the licence
   * and bus (same reach as edit: out of reach is the same 404 as unknown).
   */
  async staffDetail(actor: UserActor, id: string): Promise<StaffDetail> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        ...staffRowSelect,
        gender: true,
        enable2FA: true,
        lockedReason: true,
        passwordSet: true,
        realm: true,
        companyId: true,
        company: { select: { id: true, name: true } },
        createdBy: { select: { firstName: true, lastName: true, role: true } },
      },
    });
    if (!userInReach(actor, user, 'view') || !user) {
      throw new NotFoundException(`User with id = ${id} not found.`);
    }
    const { company, createdBy, ...rest } = user;
    return {
      ...toStaffRow(rest),
      gender: rest.gender,
      enable2FA: rest.enable2FA,
      passwordSet: rest.passwordSet,
      realm: rest.realm,
      companyId: rest.companyId,
      company,
      createdBy,
      ...(await staffAssignment(this.prisma, user)),
    };
  }

  /**
   * Turns sign-in on or off (F16 reach, never your own account). Unchanged
   * without a note is a 409; with a note, the note alone is recorded.
   * Turning it off ends the user's sessions.
   */
  async setStaffStatus(
    actor: UserActor,
    id: string,
    enabled: boolean,
    note?: string,
  ): Promise<StaffDetail> {
    if (id === actor.userId) {
      throw new BadRequestException(
        'You cannot change the status of your own account.',
      );
    }
    const changed = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ enabled: boolean }[]>`
        SELECT "enabled" FROM users WHERE id = ${id}::uuid FOR UPDATE`;
      const target = await tx.user.findUnique({
        where: { id },
        select: { companyId: true, role: true },
      });
      if (!locked[0] || !userInReach(actor, target, 'edit') || !target) {
        throw new NotFoundException(`User with id = ${id} not found.`);
      }
      const previous = locked[0].enabled;
      if (previous === enabled && !note) {
        throw new ConflictException(
          `The account is already ${enabled ? 'Active' : 'Inactive'}.`,
        );
      }
      if (previous !== enabled) {
        await tx.user.update({ where: { id }, data: { enabled } });
      }
      await recordAudit(tx, {
        actor,
        action: 'user.status_changed',
        entityType: 'user',
        entityId: id,
        companyId: target.companyId,
        details: { enabled, previousEnabled: previous, note },
      });
      return previous !== enabled;
    });
    if (changed && !enabled) {
      await endAllSessions(this.redis, id);
    }
    return this.staffDetail(actor, id);
  }

  /** A driver's duty status (recorded and shown, not enforced; 2026-12-26). */
  async setDutyStatus(
    actor: UserActor,
    id: string,
    status: DriverStatus,
    note?: string,
  ): Promise<StaffDetail> {
    await this.prisma.$transaction(async (tx) => {
      const target = await tx.user.findUnique({
        where: { id },
        select: {
          companyId: true,
          role: true,
          driver: { select: { id: true } },
        },
      });
      if (!userInReach(actor, target, 'edit') || !target) {
        throw new NotFoundException(`User with id = ${id} not found.`);
      }
      if (target.role !== Role.DRIVER || !target.driver) {
        throw new BadRequestException('Only a driver has a duty status.');
      }
      const locked = await tx.$queryRaw<{ status: string }[]>`
        SELECT "status"::text AS status FROM drivers WHERE id = ${target.driver.id}::uuid FOR UPDATE`;
      const previous = locked[0]?.status;
      const unchanged = previous === (status as string);
      if (unchanged && !note) {
        throw new ConflictException(
          `The driver is already ${DUTY_LABEL[status]}.`,
        );
      }
      if (!unchanged) {
        await tx.driver.update({
          where: { id: target.driver.id },
          data: {
            status: status as string as DbDriverStatus,
            updatedById: actor.userId,
          },
        });
      }
      await recordAudit(tx, {
        actor,
        action: 'user.duty_status_changed',
        entityType: 'user',
        entityId: id,
        companyId: target.companyId,
        details: { status, previousStatus: previous, note },
      });
    });
    return this.staffDetail(actor, id);
  }

  /** A driver's licence edit (number, class, issue and expiry dates). */
  async updateDriverLicense(
    actor: UserActor,
    id: string,
    data: DriverLicenseDTO,
  ): Promise<StaffDetail> {
    assertLicenseDates(data.issuedOn, data.expiresOn);
    const target = await this.prisma.user.findUnique({
      where: { id },
      select: {
        companyId: true,
        role: true,
        driver: {
          select: {
            id: true,
            licenseNumber: true,
            licenseClass: true,
            drivingLicensIssuedOn: true,
            drivingLicenseExpresOn: true,
          },
        },
      },
    });
    if (!userInReach(actor, target, 'edit') || !target) {
      throw new NotFoundException(`User with id = ${id} not found.`);
    }
    const driver = target.driver;
    if (target.role !== Role.DRIVER || !driver) {
      throw new BadRequestException('Only a driver has licence details.');
    }
    const fields = [
      driver.licenseNumber !== data.licenseNumber && 'licenseNumber',
      driver.licenseClass !== data.licenseClass && 'licenseClass',
      driver.drivingLicensIssuedOn.getTime() !== data.issuedOn.getTime() &&
        'issuedOn',
      driver.drivingLicenseExpresOn.getTime() !== data.expiresOn.getTime() &&
        'expiresOn',
    ].filter((f): f is string => !!f);
    if (fields.length > 0) {
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.driver.update({
            where: { id: driver.id },
            data: {
              licenseNumber: data.licenseNumber,
              licenseClass: data.licenseClass,
              drivingLicensIssuedOn: data.issuedOn,
              drivingLicenseExpresOn: data.expiresOn,
              updatedById: actor.userId,
            },
          });
          await recordAudit(tx, {
            actor,
            action: 'user.license_updated',
            entityType: 'user',
            entityId: id,
            companyId: target.companyId,
            details: { fields },
          });
        });
      } catch (error) {
        if (uniqueClash(error)) throw new ConflictException(LICENSE_TAKEN);
        throw error;
      }
    }
    return this.staffDetail(actor, id);
  }

  /** Account and duty status changes, newest first, ending with the creation. */
  async staffStatusHistory(
    actor: UserActor,
    id: string,
  ): Promise<StaffHistoryEntry[]> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        companyId: true,
        role: true,
        createdAt: true,
        createdById: true,
      },
    });
    if (!userInReach(actor, user, 'view') || !user) {
      throw new NotFoundException(`User with id = ${id} not found.`);
    }
    const rows = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'user',
        entityId: id,
        action: { in: ['user.status_changed', 'user.duty_status_changed'] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: STATUS_HISTORY_LIMIT,
      select: {
        id: true,
        action: true,
        actorId: true,
        createdAt: true,
        details: true,
      },
    });
    const actorIds = [
      ...new Set(
        [...rows.map((r) => r.actorId), user.createdById].filter(
          (a): a is string => !!a,
        ),
      ),
    ];
    const actors = actorIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, firstName: true, lastName: true, role: true },
        })
      : [];
    const byId = new Map(actors.map((a) => [a.id, a]));
    const actorOf = (actorId: string | null) =>
      (actorId && byId.get(actorId)) || null;

    const entries: StaffHistoryEntry[] = rows.map((row) => {
      const d = asRecord(row.details);
      const text = (v: unknown) => (typeof v === 'string' ? v : null);
      const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
      return row.action === 'user.duty_status_changed'
        ? {
            id: row.id,
            kind: 'duty',
            at: row.createdAt,
            actor: actorOf(row.actorId),
            status: text(d.status),
            previousStatus: text(d.previousStatus),
            note: text(d.note),
          }
        : {
            id: row.id,
            kind: 'account',
            at: row.createdAt,
            actor: actorOf(row.actorId),
            enabled: bool(d.enabled),
            previousEnabled: bool(d.previousEnabled),
            note: text(d.note),
          };
    });
    entries.push({
      id: `created-${id}`,
      kind: 'created',
      at: user.createdAt,
      actor: actorOf(user.createdById),
      note: null,
    });
    return entries;
  }
}

// ---------------------------------------------------------------- users pages: helpers

const STATUS_HISTORY_LIMIT = 50;

const DUTY_LABEL: Record<DriverStatus, string> = {
  [DriverStatus.ACTIVE]: 'Active',
  [DriverStatus.ON_LIVE]: 'On Leave',
  [DriverStatus.SUSPENDED]: 'Suspended',
  [DriverStatus.INACTIVE]: 'Inactive',
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Who the users pages manage (2026-12-26): a super admin, the platform's super
 * admins (no company); a company admin, the staff of their own company.
 */
function staffScope(actor: UserActor): Prisma.UserWhereInput {
  if (isSuperAdminActor(actor)) {
    return { role: Role.SUPER_ADMIN, companyId: null };
  }
  if (isCompanyAdminActor(actor)) {
    return {
      companyId: actor.companyId!,
      role: { in: [...COMPANY_ROLES] as Role[] },
    };
  }
  throw new ForbiddenException('You are not allowed to view users.');
}

/** See STAFF_STATUSES: the account first, then a driver's duty status. */
function staffStatusWhere(status: StaffStatus): Prisma.UserWhereInput {
  switch (status) {
    case 'ACTIVE':
      return {
        enabled: true,
        OR: [
          { driver: { is: null } },
          { driver: { is: { status: 'ACTIVE' } } },
        ],
      };
    case 'INACTIVE':
      return {
        OR: [{ enabled: false }, { driver: { is: { status: 'INACTIVE' } } }],
      };
    case 'ON_LEAVE':
      return { enabled: true, driver: { is: { status: 'ON_LIVE' } } };
    case 'SUSPENDED':
      return { enabled: true, driver: { is: { status: 'SUSPENDED' } } };
  }
}

export function staffStatusOf(
  enabled: boolean,
  driverStatus: string | null | undefined,
): StaffStatus {
  if (!enabled || driverStatus === 'INACTIVE') return 'INACTIVE';
  if (driverStatus === 'ON_LIVE') return 'ON_LEAVE';
  if (driverStatus === 'SUSPENDED') return 'SUSPENDED';
  return 'ACTIVE';
}

/** Every word must match the first or last name, phone or email. */
function staffSearchWhere(search: string | undefined): Prisma.UserWhereInput {
  const words = (search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
  return words.length
    ? {
        AND: words.map((word) => ({
          OR: [
            { firstName: { contains: word, mode: 'insensitive' } },
            { lastName: { contains: word, mode: 'insensitive' } },
            { phone: { contains: word } },
            { email: { contains: word, mode: 'insensitive' } },
          ],
        })),
      }
    : {};
}

const staffRowSelect = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  role: true,
  enabled: true,
  profilePictureUrl: true,
  lastLogin: true,
  createdAt: true,
  driver: { select: { status: true } },
} satisfies Prisma.UserSelect;

type StaffRowSource = Prisma.UserGetPayload<{ select: typeof staffRowSelect }>;

export interface StaffRow {
  id: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string;
  role: Role;
  enabled: boolean;
  /** The driver's duty status; null for everyone else. */
  dutyStatus: DbDriverStatus | null;
  status: StaffStatus;
  profilePictureUrl: string | null;
  lastLogin: Date | null;
  createdAt: Date;
}

function toStaffRow(user: StaffRowSource): StaffRow {
  const dutyStatus = user.driver?.status ?? null;
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    phone: user.phone,
    role: user.role,
    enabled: user.enabled,
    dutyStatus,
    status: staffStatusOf(user.enabled, dutyStatus),
    profilePictureUrl: user.profilePictureUrl,
    lastLogin: user.lastLogin,
    createdAt: user.createdAt,
  };
}

export interface StaffStats {
  total: number;
  active: number;
  inactive: number;
  onLeave: number;
  suspended: number;
  byRole: Record<string, number>;
}

type HistoryActor = {
  id: string;
  firstName: string;
  lastName: string;
  role: Role;
} | null;

export type StaffHistoryEntry =
  | {
      id: string;
      kind: 'account';
      at: Date;
      actor: HistoryActor;
      enabled: boolean | null;
      previousEnabled: boolean | null;
      note: string | null;
    }
  | {
      id: string;
      kind: 'duty';
      at: Date;
      actor: HistoryActor;
      status: string | null;
      previousStatus: string | null;
      note: string | null;
    }
  | { id: string; kind: 'created'; at: Date; actor: HistoryActor; note: null };

export interface StaffDetail extends StaffRow, StaffAssignment {
  gender: Gender | null;
  enable2FA: boolean;
  passwordSet: boolean;
  realm: Realm;
  companyId: string | null;
  company: { id: string; name: string } | null;
  createdBy: { firstName: string; lastName: string; role: Role } | null;
}
