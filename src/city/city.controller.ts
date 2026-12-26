import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import {
  CityService,
  type CityDetailResponse,
  type CityStats,
} from './city.service';
import type { CityResponse } from 'src/prisma/selects';
import type { UserActor } from 'src/user/user.service';
import { UpdateCityDTO } from 'src/dto/update-city.dto';
import {
  ApiOperation,
  ApiBody,
  ApiResponse,
  ApiBearerAuth,
  ApiTags,
} from '@nestjs/swagger';
import { RequireAccess } from 'src/decorators/access.decorator';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { CreateBusDTO } from 'src/dto/create-bus.dto';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { CreateCityDTO } from 'src/dto/create-city.dto';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { CityListQueryDto } from 'src/dto/city-list-query.dto';

@ApiTags('City')
@ApiBearerAuth('accessToken')
@Controller('cities')
export class CityController {
  constructor(private service: CityService) {}

  @Get()
  async findAll(
    @Query(
      new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    )
    options: CityListQueryDto,
  ) {
    return await this.service.findAll(options);
  }

  // Declared before any cities/:id route, which would take "stats" as an id.
  @Get('stats')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({ summary: 'Cities directory summary (super admin)' })
  async cityStats(): Promise<{ data: CityStats }> {
    return { data: await this.service.cityStats() };
  }

  @Post('create')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.SYSTEM, REALM.TRANSPORT_COMPANY], [ROLE.SUPER_ADMIN])
  @ApiOperation({ summary: 'Create city' })
  @ApiBody({
    type: CreateCityDTO,
    description: 'Create a city in which transport companies operate',
  })
  @ApiResponse({ status: 201, description: 'City created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  async addModelForCompany(
    @CurrentUser('userId') id: string, // F57: was 'sub', always undefined
    @Body() data: CreateCityDTO,
  ) {
    return await this.service.create(id, data);
  }

  // Declared after 'stats', which would otherwise be taken as an id.
  @Get(':id')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary: 'One city with its active route and terminal counts (super admin)',
  })
  async findOne(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: CityDetailResponse }> {
    const city = await this.service.findOne(id);
    if (!city) throw new NotFoundException(`City with id = ${id} not found.`);
    return { data: city };
  }

  @Patch(':id')
  @UseGuards(AccessTokenJWTGuard, AccessGuard)
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({ summary: 'Rename a city or change its region (super admin)' })
  @ApiBody({ type: UpdateCityDTO })
  @ApiResponse({ status: 200, description: 'The city as saved' })
  @ApiResponse({ status: 404, description: 'No such city' })
  @ApiResponse({
    status: 409,
    description: 'Another city of that region has the name',
  })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() data: UpdateCityDTO,
  ): Promise<CityResponse> {
    return await this.service.update(id, data, actor);
  }
}
