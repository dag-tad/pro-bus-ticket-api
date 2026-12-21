import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { PaginationDto } from 'src/dto/pagination.dto';
import {
  CreateSavedPassengerDto,
  UpdateSavedPassengerDto,
} from 'src/dto/saved-passenger.dto';
import { REALM } from 'src/enums/realm.enum';
import { SavedPassengersService } from './saved-passengers.service';

/**
 * F42 (PB09, PR01–PR07): the signed-in passenger's saved passengers. Every
 * route works on the caller's own list only; another account's entry is 404.
 */
@Controller('saved-passengers')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
@RequireAccess([REALM.PASSANGER, REALM.PROXY_BOOKER], ['*'])
export class SavedPassengersController {
  constructor(private readonly service: SavedPassengersService) {}

  @Get()
  @ApiOperation({
    summary:
      'Your saved passengers, by name; search matches name, label, phone or national ID',
  })
  async list(
    @CurrentUser('userId') userId: string,
    @Query() options: PaginationDto,
  ) {
    return await this.service.list(userId, options);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of your saved passengers' })
  async get(
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { data: await this.service.get(userId, id) };
  }

  @Post()
  @ApiOperation({ summary: 'Save a passenger to your list' })
  async create(
    @CurrentUser('userId') userId: string,
    @Body() body: CreateSavedPassengerDto,
  ) {
    return { data: await this.service.create(userId, body) };
  }

  @Patch(':id')
  @ApiOperation({
    summary:
      'Edit a saved passenger; bookings already made keep the details they were made with',
  })
  async update(
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateSavedPassengerDto,
  ) {
    return { data: await this.service.update(userId, id, body) };
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Remove a saved passenger; bookings already made are not changed',
  })
  async remove(
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return { data: await this.service.remove(userId, id) };
  }
}
