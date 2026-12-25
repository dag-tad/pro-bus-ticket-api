import {
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import {
  CompanyBookingsQueryDto,
  CompanyMetricsQueryDto,
  ReportSummaryQueryDto,
  RevenueReportQueryDto,
  TransactionsQueryDto,
} from 'src/dto/report.dto';
import { ReportService } from './report.service';

/** A company admin always has a company (F04d); never trust the query. */
function ownCompany(companyId: string | null | undefined): string {
  if (!companyId) throw new ForbiddenException('No company is linked to you.');
  return companyId;
}

/**
 * F47: reports. The company admin sees their own company only (the query's
 * companyId is ignored); the super admin sees every company or one.
 */
@ApiTags('reports')
@ApiBearerAuth('accessToken')
@Controller('reports')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class ReportController {
  constructor(private readonly reports: ReportService) {}

  @Get('company/revenue')
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({
    summary:
      'Revenue of your company per day, week or month, by the day paid, net of refunds (TC07)',
  })
  async companyRevenue(
    @CurrentUser('companyId') companyId: string | null,
    @Query() query: RevenueReportQueryDto,
  ) {
    return await this.reports.revenue(ownCompany(companyId), query, false);
  }

  @Get('company/summary')
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({
    summary:
      'Totals, self vs proxy and online vs counter bookings, popular routes (TC04)',
  })
  async companySummary(
    @CurrentUser('companyId') companyId: string | null,
    @Query() query: ReportSummaryQueryDto,
  ) {
    return await this.reports.summary(ownCompany(companyId), query, false);
  }

  @Get('company/bookings')
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: 'Bookings on your trips, newest first (TC03)' })
  async companyBookings(
    @CurrentUser('companyId') companyId: string | null,
    @Query() query: CompanyBookingsQueryDto,
  ) {
    return await this.reports.companyBookings(ownCompany(companyId), query);
  }

  @Get('platform/revenue')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary:
      'Platform revenue per day, week or month, with service fee and commission (AD04)',
  })
  async platformRevenue(@Query() query: RevenueReportQueryDto) {
    return await this.reports.revenue(query.companyId ?? null, query, true);
  }

  @Get('platform/summary')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary:
      'Totals, popular routes, top companies and proxy-booking analytics (AD04, AD05)',
  })
  async platformSummary(@Query() query: ReportSummaryQueryDto) {
    return await this.reports.summary(query.companyId ?? null, query, true);
  }

  @Get('platform/companies')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary:
      'Every company with its buses, bookings, net fare and commission for the range (AD04)',
  })
  async platformCompanies(@Query() query: CompanyMetricsQueryDto) {
    return await this.reports.companies(query);
  }

  @Get('platform/companies/:id')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary:
      "One company's figures for the range and the one before it, its buses and its fleet by model (AD04)",
  })
  async platformCompany(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: CompanyMetricsQueryDto,
  ) {
    return await this.reports.companyDetail(id, query);
  }

  @Get('platform/transactions')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary: 'Payments, newest first, with their booking and refunds (AD03)',
  })
  async transactions(@Query() query: TransactionsQueryDto) {
    return await this.reports.transactions(query);
  }
}
