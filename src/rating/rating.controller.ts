import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import {
  HideRatingDto,
  RatingListQueryDto,
  RespondToRatingDto,
  SubmitRatingDto,
} from 'src/dto/rating.dto';
import { RatingService } from './rating.service';

/**
 * F45: ratings and reviews. Rating codes and a company's reviews are public;
 * replies are for the company admin; hiding is for the super admin.
 */
@ApiTags('ratings')
@Controller('ratings')
export class RatingController {
  constructor(private readonly ratings: RatingService) {}

  @Get('requests/:code')
  @ApiOperation({
    summary: 'The trip a rating code is for, and whether it can still be used',
  })
  async getRequest(@Param('code') code: string) {
    return { data: await this.ratings.getRequest(code) };
  }

  @Post('requests/:code')
  @ApiOperation({
    summary: 'Rate the trip from 1 to 5 (once per code, within 7 days)',
  })
  async submit(@Param('code') code: string, @Body() body: SubmitRatingDto) {
    return { data: await this.ratings.submit(code, body) };
  }

  @Get('companies/:companyId')
  @ApiOperation({
    summary: "A company's reviews, newest first, with its average rating",
  })
  async listPublic(
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Query() query: RatingListQueryDto,
  ) {
    return await this.ratings.listPublic(companyId, query);
  }

  @Get('company')
  @ApiBearerAuth('accessToken')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: "Your company's reviews, hidden ones marked" })
  async listForCompany(
    @CurrentUser('companyId') companyId: string,
    @Query() query: RatingListQueryDto,
  ) {
    return await this.ratings.listForCompany(companyId, query);
  }

  @Put(':id/response')
  @ApiBearerAuth('accessToken')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.TRANSPORT_COMPANY], [ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: 'Reply to a review of your company (replaces)' })
  async respond(
    @CurrentUser('companyId') companyId: string | null,
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RespondToRatingDto,
  ) {
    return { data: await this.ratings.respond(companyId, userId, id, body) };
  }

  @Get()
  @ApiBearerAuth('accessToken')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({ summary: 'All reviews, newest first' })
  async listAll(@Query() query: RatingListQueryDto) {
    return await this.ratings.listAll(query);
  }

  @Post(':id/hide')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('accessToken')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary: 'Hide an abusive review: not shown, not in the average',
  })
  async hide(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: HideRatingDto,
  ) {
    return { data: await this.ratings.hide(user, id, body) };
  }

  @Post(':id/unhide')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('accessToken')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({ summary: 'Show a hidden review again' })
  async unhide(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: AuthUser,
  ) {
    return { data: await this.ratings.unhide(id, user) };
  }
}
