import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import { UpdateProfileDto } from 'src/dto/update-profile.dto';
import { REALM } from 'src/enums/realm.enum';
import { PassengerProfileService } from './passenger-profile.service';

/**
 * The passenger profile page (decisions 2026-12-31). Every route works on the
 * caller's own account; there is no id to change.
 */
@Controller('profile')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
export class PassengerProfileController {
  constructor(private readonly service: PassengerProfileService) {}

  @Get()
  @ApiOperation({
    summary:
      'Your profile: details, member since, last sign-in and completed trips',
  })
  async get(@CurrentUser('userId') userId: string) {
    return { data: await this.service.get(userId) };
  }

  @Patch()
  @ApiOperation({
    summary:
      'Edit your name, email, national ID or city; the phone is not editable here',
  })
  async update(@CurrentUser() user: AuthUser, @Body() body: UpdateProfileDto) {
    return {
      data: await this.service.update(
        { userId: user.userId, role: user.role },
        body,
      ),
    };
  }
}
