import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { UpdateCompanyCommissionDTO } from 'src/dto/update-company-commission.dto';
import { formatDecimal } from 'src/prisma/decimal';
import { CommissionType } from 'src/enums/commission-type.enum';
import { CreateTransportCompanyDTO } from 'src/dto/create-transport-company.dto';
import * as fs from 'fs';
import { ImageUploader } from './cloudinary.config';
import { CompanyListQueryDto } from 'src/dto/company-list-query.dto';
import { PaginatedResponse } from 'src/interfaces/paginatedResponse.interface';
import { CompanyStatus } from 'src/enums/transport-company.enum';
import { generateOtp } from 'src/auth/auth.service';
import * as bcrypt from 'bcrypt';
import {
  deliverQueued,
  queueSms,
  sendAndLog,
  sendEmailAndLog,
} from 'src/notification/outbox';
import { UpdateTransportCompanyDTO } from 'src/dto/update-transport-company.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from 'src/generated/prisma/client';
import {
  CompanyStatus as DbCompanyStatus,
  NotificationKind,
  Role as DbRole,
} from 'src/generated/prisma/enums';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { resolveSort } from 'src/common/sorting';
import {
  CompanyBankDetails,
  TransportCompanyResponse,
  companyBankDetails,
  toTransportCompanyResponse,
  userPublicSelect,
} from 'src/prisma/selects';
import { companyScopeOf, type ScopeActor } from 'src/common/company-scope';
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
/** The list is for the super admin and a company's own admin: bank details included. */
export type TransportCompanyWithUsers = TransportCompanyResponse & {
  users: PublicUser[];
  bank: CompanyBankDetails;
};

const companyDocumentSelect = {
  id: true,
  type: true,
  name: true,
  description: true,
  fileUrl: true,
  createdAt: true,
} satisfies Prisma.CompanyDocumentSelect;

/** The company admins the detail page lists: contact details only. */
const companyAdminSelect = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  enabled: true,
  lastLogin: true,
} satisfies Prisma.UserSelect;

export type CompanyDetail = TransportCompanyResponse & {
  bank: CompanyBankDetails;
  documents: Prisma.CompanyDocumentGetPayload<{
    select: typeof companyDocumentSelect;
  }>[];
  admins: Prisma.UserGetPayload<{ select: typeof companyAdminSelect }>[];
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

type BankInput = {
  bankName?: string | null;
  bankAccountNumber?: string | null;
  bankAccountHolder?: string | null;
};

/** Bank details are all three or none (decisions 2026-12-24). */
function checkBankComplete(bank: BankInput) {
  const given = [bank.bankName, bank.bankAccountNumber, bank.bankAccountHolder]
    .map((v) => Boolean(v))
    .filter(Boolean).length;
  if (given !== 0 && given !== 3) {
    throw new BadRequestException(
      'Give the bank name, the account number and the account holder name together.',
    );
  }
}

/** Removes uploaded temporary files; a missing file is not an error. */
async function removeUploads(files: (Express.Multer.File | undefined)[]) {
  await Promise.all(
    files.flatMap((f) => (f ? [fs.promises.rm(f.path, { force: true })] : [])),
  );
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
    bankName: data.bankName,
    bankAccountNumber: data.bankAccountNumber,
    bankAccountHolder: data.bankAccountHolder,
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
    options: CompanyListQueryDto,
    companyId: string | null = null,
  ): Promise<PaginatedResponse<TransportCompanyWithUsers>> {
    const { page = 1, limit = 10, search, sortBy, sortOrder, status } = options;
    const orderBy = resolveSort(
      sortBy,
      sortOrder,
      COMPANY_SORT_FIELDS,
      'createdAt',
    );

    const where: Prisma.TransportCompanyWhereInput = {
      ...(companyId ? { id: companyId } : {}),
      ...(status ? { status: status as string as DbCompanyStatus } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { tradeName: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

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
        bank: companyBankDetails(company),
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
    documents: Express.Multer.File[] = [],
  ) {
    const id = userIdOf(actor);
    try {
      checkBankComplete(data);
      const types = data.documentTypes ?? [];
      const descriptions = data.documentDescriptions ?? [];
      if (documents.length !== types.length) {
        throw new BadRequestException(
          'Give one document type for each uploaded document.',
        );
      }
      if (descriptions.length > documents.length) {
        throw new BadRequestException(
          'There are more document descriptions than documents.',
        );
      }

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

      const uploadedDocuments: {
        type: string;
        name: string;
        description: string | null;
        fileUrl: string;
      }[] = [];
      for (const [i, document] of documents.entries()) {
        const uploaded = await this.imageUploader.uploadImage(
          document.path,
          'company-documents',
        );
        uploadedDocuments.push({
          type: types[i],
          name: document.originalname,
          description: descriptions[i] || null,
          fileUrl: uploaded.url,
        });
      }
      await removeUploads(documents);

      // ACTIVE at registration is the super admin approving it there and then.
      const status = (data.status ??
        CompanyStatus.PENDING) as string as DbCompanyStatus;
      const approval =
        data.status === CompanyStatus.ACTIVE
          ? { approvedById: id, approvedAt: new Date() }
          : {};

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
            bankName: data.bankName,
            bankAccountNumber: data.bankAccountNumber,
            bankAccountHolder: data.bankAccountHolder,
            status,
            ...approval,
            createdById: id,
            createdAt: new Date(),
          },
        });

        if (uploadedDocuments.length > 0) {
          await tx.companyDocument.createMany({
            data: uploadedDocuments.map((d) => ({
              ...d,
              companyId: company.id,
              uploadedById: id,
            })),
          });
        }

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
          details: {
            adminUserId: user.id,
            status: company.status,
            documents: uploadedDocuments.length,
            bankDetails: Boolean(company.bankName),
          },
        });

        return {
          company: {
            ...toTransportCompanyResponse(company),
            bank: companyBankDetails(company),
            documents: uploadedDocuments.length,
          },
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
      // The temporary uploads are not kept when the registration fails.
      await removeUploads([file, ...documents]);
      // Never the raw error (F24): unexpected ones become a plain 500.
      const detail = uniqueViolationDetail(error, data);
      if (detail) {
        throw new ConflictException(detail);
      }

      throw error;
    }
  }

  /** Super admin only (the controller): with its bank details, documents and admins. */
  async getCompanyById(id: string): Promise<CompanyDetail | null> {
    const company = await this.prisma.transportCompany.findUnique({
      where: { id },
      include: {
        documents: {
          select: companyDocumentSelect,
          orderBy: { createdAt: 'asc' },
        },
        users: {
          where: { role: DbRole.COMPANY_ADMIN },
          select: companyAdminSelect,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        },
      },
    });
    if (!company) return null;
    const { documents, users, ...row } = company;
    return {
      ...toTransportCompanyResponse(row),
      bank: companyBankDetails(row),
      documents,
      admins: users,
    };
  }

  /**
   * The super admin changes any company; a company admin only their own
   * (`scope`, from the controller: a company admin's bank details must not be
   * set on another company). Bank details stay all three or none.
   */
  async updateTransportCompany(
    id: string,
    data: UpdateTransportCompanyDTO,
    file?: Express.Multer.File,
    actor?: ActorRef & ScopeActor,
  ): Promise<{ success: boolean; message: string }> {
    const scope = actor ? companyScopeOf(actor) : null;
    if (scope !== null && scope !== id) {
      await removeUploads([file]);
      throw new ForbiddenException('You can only change your own company.');
    }
    if (
      data.bankName !== undefined ||
      data.bankAccountNumber !== undefined ||
      data.bankAccountHolder !== undefined
    ) {
      const current = await this.prisma.transportCompany.findUnique({
        where: { id },
        select: {
          bankName: true,
          bankAccountNumber: true,
          bankAccountHolder: true,
        },
      });
      try {
        checkBankComplete({
          bankName: data.bankName ?? current?.bankName,
          bankAccountNumber:
            data.bankAccountNumber ?? current?.bankAccountNumber,
          bankAccountHolder:
            data.bankAccountHolder ?? current?.bankAccountHolder,
        });
      } catch (error) {
        await removeUploads([file]);
        throw error;
      }
    }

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

  /**
   * Decisions 2026-12-25: a reason / audit note is accepted with any status
   * and required for SUSPENDED and REJECTED; it is kept in the audit entry (a
   * super admin's note, not passenger data), and REJECTED also stores it as
   * the company's `rejectionReason`. With `notifyAdmin` the company's admins
   * get an SMS (queued with the change, sent after commit, retried) and an
   * email (sent after commit, not retried; skipped and recorded as failed
   * without SMTP settings).
   */
  async updateStatus(
    id: string,
    status: CompanyStatus,
    actor: UserRef,
    options: { reason?: string; notifyAdmin?: boolean } = {},
  ): Promise<CompanyStatusResult> {
    const actorId = userIdOf(actor);
    const reason = options.reason?.trim() || undefined;
    const notifyAdmin = options.notifyAdmin ?? false;
    if (!reason && STATUSES_NEEDING_REASON.includes(status)) {
      throw new BadRequestException(
        `A reason is required to set the status to ${status}.`,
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
          ? { rejectionReason: reason }
          : {};

    const result = await this.prisma.$transaction(async (tx) => {
      // Locked, so the recorded previous status is the one this change replaced.
      const [company] = await tx.$queryRaw<
        { name: string; status: string }[]
      >`SELECT name, status::text AS status FROM transport_companies
        WHERE id = ${id}::uuid FOR UPDATE`;
      if (!company) return null;

      await tx.transportCompany.update({
        where: { id },
        data: {
          status: status as string as DbCompanyStatus,
          updatedById: actorId,
          ...approval,
        },
      });
      await recordAudit(tx, {
        actor: auditActor(actor),
        action: 'company.status_changed',
        entityType: 'company',
        entityId: id,
        companyId: id,
        details: {
          status,
          previousStatus: company.status,
          rejected: status === CompanyStatus.REJECTED,
          reason,
          notifyAdmin,
        },
      });
      if (!notifyAdmin) return { company, admins: [], queued: [] };

      const admins = await tx.user.findMany({
        where: { companyId: id, role: DbRole.COMPANY_ADMIN },
        select: { firstName: true, lastName: true, phone: true, email: true },
        orderBy: { createdAt: 'asc' },
      });
      const queued = await queueSms(
        tx,
        admins.map((admin) => ({
          kind: NotificationKind.company_status,
          phone: admin.phone,
          message: companyStatusSms(admin, company.name, status, reason),
        })),
      );
      return { company, admins, queued };
    });

    if (!result) {
      return { success: false, message: 'Company status update failed' };
    }

    const response: CompanyStatusResult = {
      success: true,
      message: "'Company status updated successfully",
    };
    if (!notifyAdmin) return response;

    const { company, admins, queued } = result;
    const withEmail = admins.filter((admin) => admin.email?.trim());
    const [smsSent, emailResults] = await Promise.all([
      deliverQueued(this.prisma, queued),
      Promise.all(
        withEmail.map((admin) =>
          sendEmailAndLog(
            this.prisma,
            NotificationKind.company_status,
            { email: admin.email!.trim(), phone: admin.phone },
            `${company.name}: company status changed to ${COMPANY_STATUS_LABELS[status]}`,
            companyStatusEmail(admin, company.name, status, reason),
          ),
        ),
      ),
    ]);
    response.notifications = {
      admins: admins.length,
      smsSent,
      emailsSent: emailResults.filter(Boolean).length,
      emailsAttempted: withEmail.length,
    };
    return response;
  }

  /**
   * The Manage Company page's history, newest first (at most 50): the
   * company's creation and each status change, from the audit log. Entries
   * written before 2026-12-25 have no reason.
   */
  async statusHistory(id: string): Promise<CompanyStatusHistoryEntry[]> {
    const company = await this.prisma.transportCompany.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!company) {
      throw new NotFoundException('Transport company not found.');
    }

    const entries = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'company',
        entityId: id,
        action: { in: ['company.created', 'company.status_changed'] },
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
      ...new Set(entries.flatMap((e) => (e.actorId ? [e.actorId] : []))),
    ];
    const actors = actorIds.length
      ? await this.prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, firstName: true, lastName: true, role: true },
        })
      : [];
    const actorById = new Map(actors.map((a) => [a.id, a]));

    return entries.map((entry) => {
      const details = (
        entry.details && typeof entry.details === 'object' ? entry.details : {}
      ) as Record<string, unknown>;
      const text = (key: string) =>
        typeof details[key] === 'string' ? details[key] : null;
      const actor = entry.actorId ? actorById.get(entry.actorId) : undefined;
      return {
        id: entry.id,
        action: entry.action as CompanyStatusHistoryEntry['action'],
        status: text('status'),
        previousStatus: text('previousStatus'),
        reason: text('reason'),
        at: entry.createdAt,
        actor: actor
          ? {
              id: actor.id,
              firstName: actor.firstName,
              lastName: actor.lastName,
              role: actor.role,
            }
          : null,
      };
    });
  }
}

/** A status change needs a reason / audit note for these (decisions 2026-12-25). */
export const STATUSES_NEEDING_REASON: readonly CompanyStatus[] = [
  CompanyStatus.SUSPENDED,
  CompanyStatus.REJECTED,
];

const STATUS_HISTORY_LIMIT = 50;

export const COMPANY_STATUS_LABELS: Record<CompanyStatus, string> = {
  [CompanyStatus.ACTIVE]: 'Active',
  [CompanyStatus.PENDING]: 'Pending Review',
  [CompanyStatus.INACTIVE]: 'Inactive',
  [CompanyStatus.SUSPENDED]: 'Suspended',
  [CompanyStatus.REJECTED]: 'Rejected',
};

/** What a company admin's account can do now, in the status messages. */
const COMPANY_STATUS_EFFECTS: Record<CompanyStatus, string> = {
  [CompanyStatus.ACTIVE]:
    'Its trips can be found and booked by passengers again.',
  [CompanyStatus.PENDING]:
    'Its trips cannot be found or booked until the review is complete.',
  [CompanyStatus.INACTIVE]:
    'Its trips cannot be found or booked while it is inactive.',
  [CompanyStatus.SUSPENDED]:
    'Its trips cannot be found or booked while it is suspended.',
  [CompanyStatus.REJECTED]: 'Its trips cannot be found or booked.',
};

type Recipient = { firstName: string; lastName: string };

function companyStatusSms(
  admin: Recipient,
  companyName: string,
  status: CompanyStatus,
  reason: string | undefined,
): string {
  const because = reason ? ` Reason: ${reason}` : '';
  return `Dear ${admin.firstName} ${admin.lastName}. The status of ${companyName} on Pro-Bus is now ${COMPANY_STATUS_LABELS[status]}.${because}`;
}

function companyStatusEmail(
  admin: Recipient,
  companyName: string,
  status: CompanyStatus,
  reason: string | undefined,
): string {
  return [
    `Dear ${admin.firstName} ${admin.lastName},`,
    '',
    `The status of ${companyName} on Pro-Bus is now ${COMPANY_STATUS_LABELS[status]}. ${COMPANY_STATUS_EFFECTS[status]}`,
    ...(reason ? ['', `Reason: ${reason}`] : []),
    '',
    'Bookings already made are not changed.',
    '',
    'Pro-Bus',
  ].join('\n');
}

export interface CompanyStatusResult {
  success: boolean;
  message: string;
  /** Only when the admins were to be notified: what was sent. */
  notifications?: {
    /** The company's admin accounts: each gets an SMS. */
    admins: number;
    /** SMS the provider accepted now; the rest are retried. */
    smsSent: number;
    /** Admins with an email address. */
    emailsAttempted: number;
    /** Emails the mail server accepted (0 without SMTP settings). */
    emailsSent: number;
  };
}

export interface CompanyStatusHistoryEntry {
  id: string;
  action: 'company.created' | 'company.status_changed';
  status: string | null;
  previousStatus: string | null;
  reason: string | null;
  at: Date;
  actor: {
    id: string;
    firstName: string;
    lastName: string;
    role: string;
  } | null;
}
