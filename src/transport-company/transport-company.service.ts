import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { UpdateCompanyCommissionDTO } from 'src/dto/update-company-commission.dto';
import { formatDecimal } from 'src/prisma/decimal';
import { CommissionType } from 'src/enums/commission-type.enum';
import { CreateTransportCompanyDTO } from 'src/dto/create-transport-company.dto';
import * as fs from 'fs';
import { ImageUploader } from './cloudinary.config';
import { PaginationDto } from 'src/dto/pagination.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { CompanyStatus } from 'src/enums/transport-company.enum';
import { generateOtp } from 'src/auth/auth.service';
import * as bcrypt from 'bcrypt';
import { sendAndLog } from 'src/notification/outbox';
import { UpdateTransportCompanyDTO } from 'src/dto/update-transport-company.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import { CompanyStatus as DbCompanyStatus } from 'src/generated/prisma/enums';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';
import {
  TransportCompanyResponse,
  toTransportCompanyResponse,
  userPublicSelect,
} from 'src/prisma/selects';
import {
  auditActor,
  type ActorRef,
  type UserRef,
  userIdOf,
  recordAudit,
} from 'src/audit/audit-log';

const COMPANY_SORT_FIELDS = [
  'id',
  'licenseNumber',
  'name',
  'tradeName',
  'email',
  'phoneNumber',
  'region',
  'city',
  'status',
  'commissionValue',
  'commissionType',
  'createdAt',
  'updatedAt',
  'approvedAt',
  'subscriptionStartDate',
  'subscriptionEndDate',
  'lastActiveAt',
] as const;

type PublicUser = Prisma.UserGetPayload<{ select: typeof userPublicSelect }>;
export type TransportCompanyWithUsers = TransportCompanyResponse & {
  users: PublicUser[];
};

/**
 * Unique constraints a company registration can hit, by name. With the Prisma
 * driver adapter a unique violation carries only the constraint name, not the
 * PostgreSQL detail TypeORM returned, so the detail is rebuilt from the value sent.
 */
const UNIQUE_COLUMNS: Record<
  string,
  { column: string; value: (d: CreateTransportCompanyDTO) => string }
> = {
  UQ_a000cca60bcf04454e727699490: { column: 'phone', value: (d) => d.phone },
  UQ_522b55447fb9b7dd07f1612172a: {
    column: 'licenseNumber',
    value: (d) => d.licenseNumber,
  },
  UQ_97f96904a43ef2868a791a3cf5a: { column: 'name', value: (d) => d.name },
};

function uniqueViolationDetail(
  error: unknown,
  data: CreateTransportCompanyDTO,
): string | null {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2002'
  ) {
    return null;
  }
  const cause = (
    error.meta?.driverAdapterError as
      | { cause?: { constraint?: { index?: string } } }
      | undefined
  )?.cause;
  const unique = UNIQUE_COLUMNS[cause?.constraint?.index ?? ''];
  return unique
    ? `Key (${unique.column})=(${unique.value(data)}) already exists.`
    : 'Duplicate value: a unique field already exists.';
}

/** Company columns the update DTO may change (`logo` is the uploaded file field). */
function companyUpdateData(data: UpdateTransportCompanyDTO) {
  return {
    licenseNumber: data.licenseNumber,
    name: data.name,
    tradeName: data.tradeName,
    description: data.description,
    website: data.website,
    email: data.email,
    phoneNumber: data.phoneNumber,
    alternativePhone: data.alternativePhone,
    region: data.region,
    city: data.city,
    subcity: data.subcity,
    woreda: data.woreda,
  };
}

@Injectable()
export class TransportCompanyService {
  constructor(
    private readonly imageUploader: ImageUploader,
    private readonly prisma: PrismaService,
  ) {}

  /**
   * `companyId` is the caller's scope (F16): null for a super admin (every
   * company); a company admin's list holds only their own company.
   */
  async findAll(
    options: PaginationDto,
    companyId: string | null = null,
  ): Promise<PaginatedResponse<TransportCompanyWithUsers>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder } = options;
    const orderBy = resolveSort(
      sortBy,
      sortOrder,
      COMPANY_SORT_FIELDS,
      'createdAt',
    );

    const where: Prisma.TransportCompanyWhereInput = search
      ? {
          ...(companyId ? { id: companyId } : {}),
          OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { tradeName: { contains: search, mode: 'insensitive' } },
          ],
        }
      : companyId
        ? { id: companyId }
        : {};

    const [rows, totalItems] = await this.prisma.$transaction([
      this.prisma.transportCompany.findMany({
        where,
        // Users without password, passwordHistory, fanNumber (F13 / D7).
        include: { users: { select: userPublicSelect } },
        orderBy,
        ...toSkipTake(page, limit),
      }),
      this.prisma.transportCompany.count({ where }),
    ]);

    return buildPaginatedResponse(
      rows.map(({ users, ...company }) => ({
        ...toTransportCompanyResponse(company),
        users,
      })),
      totalItems,
      page,
      limit,
    );
  }

  /**
   * Super admins only (audit F14, enforced by the controller); `id` is the
   * creating super admin, recorded on the company and its first admin.
   * Kept as before: rejections are returned (sent with status 201), not thrown.
   */
  async create(
    actor: UserRef,
    data: CreateTransportCompanyDTO,
    file?: Express.Multer.File,
  ) {
    const id = userIdOf(actor);
    try {
      const existingCompany = await this.prisma.transportCompany.findFirst({
        where: {
          OR: [{ licenseNumber: data.licenseNumber }, { name: data.name }],
        },
        select: { id: true },
      });

      if (existingCompany) {
        throw new ConflictException(
          'A company with this name or licence number already exists.',
        );
      }

      const uploadedImage = file
        ? await this.imageUploader.uploadImage(file.path)
        : undefined;

      if (file) {
        await fs.promises.unlink(file.path);
      }

      const otp = generateOtp();
      const salt = await bcrypt.genSalt();
      const hashedPassword = await bcrypt.hash(otp.toString(), salt);
      const passwordHistory = [hashedPassword].slice(
        0,
        parseInt(process.env.MAX_PASSWORD_HISTORY || '7'),
      );

      const result = await this.prisma.$transaction(async (tx) => {
        const company = await tx.transportCompany.create({
          data: {
            licenseNumber: data.licenseNumber,
            name: data.name,
            tradeName: data.tradeName,
            description: data.description,
            logoUrl: uploadedImage ? uploadedImage.url : '',
            website: data.website,
            email: data.email,
            phoneNumber: data.phoneNumber,
            alternativePhone: data.alternativePhone,
            region: data.region,
            city: data.city,
            subcity: data.subcity,
            woreda: data.woreda,
            createdById: id,
            createdAt: new Date(),
          },
        });

        // A company admin always belongs to its company (super admins never do).
        // TypeORM read the company id before it was generated and saved NULL.
        const user = await tx.user.create({
          data: {
            companyId: company.id,
            firstName: data.firstName,
            lastName: data.lastName,
            phone: data.phone,
            email: data.adminEmail,
            role: 'COMPANY_ADMIN',
            realm: 'TRANSPORT_COMPANY',
            createdById: id,
            createdAt: new Date(),
            password: hashedPassword,
            passwordHistory,
            enabled: false,
          },
          // Without password, passwordHistory, fanNumber (F13 / D7).
          select: userPublicSelect,
        });

        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'company.created',
          entityType: 'company',
          entityId: company.id,
          companyId: company.id,
          details: { adminUserId: user.id },
        });

        return {
          company: toTransportCompanyResponse(company),
          user,
          status: 201,
        };
      });

      // Sent after the commit (TypeORM sent it before the transaction committed).
      // F44: recorded without the password.
      void sendAndLog(
        this.prisma,
        'password',
        data.phone,
        `Dear ${data.firstName} ${data.lastName}. Your password is ${otp.toString()}. Please login to our system and change your password before doing anything. `,
      );

      return result;
    } catch (error) {
      // Never the raw error (F24): unexpected ones become a plain 500.
      const detail = uniqueViolationDetail(error, data);
      if (detail) {
        throw new ConflictException(detail);
      }

      throw error;
    }
  }

  async getCompanyById(id: string): Promise<TransportCompanyResponse | null> {
    const company = await this.prisma.transportCompany.findUnique({
      where: { id },
    });
    return company && toTransportCompanyResponse(company);
  }

  async updateTransportCompany(
    id: string,
    data: UpdateTransportCompanyDTO,
    file?: Express.Multer.File,
    actor?: ActorRef,
  ): Promise<{ success: boolean; message: string }> {
    const uploadedImage = file
      ? await this.imageUploader.uploadImage(file.path)
      : undefined;

    if (file) {
      await fs.promises.unlink(file.path);
    }

    const changes = {
      ...companyUpdateData(data),
      ...(uploadedImage ? { logoUrl: uploadedImage.url } : {}),
    };
    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.transportCompany.updateMany({
        where: { id },
        data: changes,
      });
      if (updated.count > 0) {
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'company.updated',
          entityType: 'company',
          entityId: id,
          companyId: id,
          details: { fields: Object.keys(changes).sort() },
        });
      }
      return updated;
    });

    if (result.count > 0) {
      return { success: true, message: "'Company updated successfully" };
    }

    return { success: false, message: 'Company update failed' };
  }

  /**
   * Super admins only (audit F14, enforced by the controller). Records who
   * changed the status; approval (ACTIVE) records who approved and when and
   * clears an earlier rejection reason; REJECTED stores the optional reason.
   */
  /**
   * F43 (AD02; decisions 2026-12-21): the super admin sets a company's
   * commission, a percent of each seat fare (at most 100) or ETB per seat.
   * Bookings record the setting when they are paid, so a change applies only
   * to bookings paid afterwards.
   */
  async updateCommission(
    id: string,
    data: UpdateCompanyCommissionDTO,
    actor: UserRef,
  ) {
    const actorId = userIdOf(actor);
    const value = new Prisma.Decimal(data.value);
    if (data.type === CommissionType.PERCENTAGE && value.greaterThan(100)) {
      throw new BadRequestException(
        'A percentage commission cannot be more than 100.',
      );
    }
    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.transportCompany.updateMany({
        where: { id },
        data: {
          commissionType: data.type,
          commissionValue: value,
          updatedById: actorId,
        },
      });
      if (updated.count > 0) {
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'company.commission_changed',
          entityType: 'company',
          entityId: id,
          companyId: id,
          details: { type: data.type, value: formatDecimal(value) },
        });
      }
      return updated;
    });
    if (result.count === 0) {
      throw new NotFoundException('Transport company not found.');
    }
    const company = await this.prisma.transportCompany.findUniqueOrThrow({
      where: { id },
      select: { id: true, commissionType: true, commissionValue: true },
    });
    return {
      id: company.id,
      commissionType: company.commissionType,
      commissionValue: formatDecimal(company.commissionValue),
    };
  }

  async updateStatus(
    id: string,
    status: CompanyStatus,
    actor: UserRef,
    rejectionReason?: string,
  ): Promise<{ success: boolean; message: string }> {
    const actorId = userIdOf(actor);
    const reason = rejectionReason?.trim();
    if (reason && status !== CompanyStatus.REJECTED) {
      throw new BadRequestException(
        'A rejection reason is only accepted with the REJECTED status.',
      );
    }

    const approval =
      status === CompanyStatus.ACTIVE
        ? {
            approvedById: actorId,
            approvedAt: new Date(),
            rejectionReason: null,
          }
        : status === CompanyStatus.REJECTED
          ? { rejectionReason: reason || null }
          : {};

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.transportCompany.updateMany({
        where: { id },
        data: {
          status: status as string as DbCompanyStatus,
          updatedById: actorId,
          ...approval,
        },
      });
      if (updated.count > 0) {
        await recordAudit(tx, {
          actor: auditActor(actor),
          action: 'company.status_changed',
          entityType: 'company',
          entityId: id,
          companyId: id,
          details: { status, rejected: status === CompanyStatus.REJECTED },
        });
      }
      return updated;
    });

    if (result.count > 0) {
      return { success: true, message: "'Company status updated successfully" };
    }

    return { success: false, message: 'Company status update failed' };
  }
}
