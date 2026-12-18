import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import {
  RefundCollectionCodeDto,
  RefundListQueryDto,
  RefundPaidDto,
} from 'src/dto/cancel-booking.dto';
import { BookingCancellationService } from './booking-cancellation.service';

type Actor = {
  userId?: string;
  role?: string;
  realm?: string;
  companyId?: string | null;
};

/**
 * Refunds collected at the company (audit F29): StarPay has no refund API, so
 * the booker collects the money from the company, whose staff record it.
 */
@Controller('refunds')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class RefundController {
  constructor(private readonly cancellations: BookingCancellationService) {}

  @Get()
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN, ROLE.SALES],
  )
  @ApiOperation({
    summary: "Refunds of the user's company (all for a super admin)",
  })
  async list(@CurrentUser() actor: Actor, @Query() query: RefundListQueryDto) {
    return await this.cancellations.listRefunds(actor, query);
  }

  @Post(':reference/collection-code')
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN, ROLE.SALES])
  @ApiOperation({
    summary:
      'Send the booker a code to collect a pending refund at the counter',
  })
  async collectionCode(
    @CurrentUser() actor: Actor,
    @Param('reference') reference: string,
    @Body() body: RefundCollectionCodeDto,
  ) {
    return await this.cancellations.requestCollectionCode(
      actor,
      reference,
      body.phone,
    );
  }

  @Post(':reference/paid')
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN, ROLE.SALES])
  @ApiOperation({ summary: 'Record that the booker collected the refund' })
  async paid(
    @CurrentUser() actor: Actor,
    @Param('reference') reference: string,
    @Body() body: RefundPaidDto,
  ) {
    return {
      data: await this.cancellations.markRefundPaid(
        actor,
        reference,
        body.phone,
        body.otp,
      ),
    };
  }
}
