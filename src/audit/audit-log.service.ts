import { BadRequestException, Injectable } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { buildPaginatedResponse, toSkipTake } from 'src/common/pagination';
import { companyScopeOf, ScopeActor } from 'src/common/company-scope';
import { AuditLogQueryDto } from 'src/dto/audit-log.dto';
import { Prisma } from 'src/generated/prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { optionalRange } from 'src/report/report.service';

/**
 * F51 (decisions 2026-12-23): reading the audit log. The super admin reads
 * every entry (or one company's with `companyId`); a company admin reads only
 * their own company's entries, whatever the query says. There is no way to
 * change or delete an entry.
 */
@Injectable()
export class AuditLogService {
  constructor(private readonly prisma: PrismaService) {}

  async list(actor: ScopeActor, query: AuditLogQueryDto) {
    const own = companyScopeOf(actor);
    if (!own && query.companyId && !isUUID(query.companyId)) {
      throw new BadRequestException('companyId must be a UUID.');
    }
    const companyId = own ?? query.companyId;
    const created = optionalRange(query);
    const where: Prisma.AuditLogWhereInput = {
      ...(companyId ? { companyId } : {}),
      ...(query.action ? { action: query.action } : {}),
      ...(query.entityType ? { entityType: query.entityType } : {}),
      ...(query.entityId ? { entityId: query.entityId } : {}),
      ...(query.actorId ? { actorId: query.actorId } : {}),
      ...(created ? { createdAt: created } : {}),
    };
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...toSkipTake(page, limit),
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return buildPaginatedResponse(rows, total, page, limit);
  }
}
