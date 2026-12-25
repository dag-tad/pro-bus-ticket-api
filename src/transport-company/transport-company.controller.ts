import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  FileFieldsInterceptor,
  FileInterceptor,
} from '@nestjs/platform-express';
import { MAX_COMPANY_DOCUMENTS } from 'src/common/company-registration';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { CreateTransportCompanyDTO } from 'src/dto/create-transport-company.dto';

import {
  type CompanyStatusResult,
  TransportCompanyService,
} from './transport-company.service';
import { AccessTokenJWTGuard } from 'src/auth/guard/access-token-jwt.guard';
import { AccessGuard } from 'src/auth/guard/access.guard';
import { RequireAccess } from 'src/decorators/access.decorator';
import { REALM } from 'src/enums/realm.enum';
import { ROLE } from 'src/enums/role.enum';
import { CompanyListQueryDto } from 'src/dto/company-list-query.dto';
import { UpdateTransportCompanyStatusDTO } from 'src/dto/update-transport-company-status.dto';
import { CurrentUser } from 'src/decorators/current-user.decorator';
import { NormalizeQueryPipe } from 'src/pipes/normalize-query.pipe';
import { UpdateTransportCompanyDTO } from 'src/dto/update-transport-company.dto';
import { UpdateCompanyCommissionDTO } from 'src/dto/update-company-commission.dto';
import { TransportCompanyResponse } from 'src/prisma/selects';
import type { UserActor } from 'src/user/user.service';
import { companyScopeOf } from 'src/common/company-scope';

@ApiTags('transport-company')
@Controller('transport-company')
@ApiBearerAuth('accessToken')
@UseGuards(AccessTokenJWTGuard, AccessGuard)
export class TransportCompanyController {
  constructor(private readonly service: TransportCompanyService) {}

  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @Get()
  async findAll(
    @Query(new NormalizeQueryPipe()) options: CompanyListQueryDto,
    @CurrentUser() actor: UserActor,
  ) {
    // A company admin lists only their own company (F16).
    return await this.service.findAll(options, companyScopeOf(actor));
  }

  @Get(':id')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN])
  @ApiOperation({ summary: 'Company detail' })
  @ApiParam({ name: 'id', description: 'Company ID', type: String })
  @ApiResponse({
    status: 200,
    description: 'Company detail fetched successfully.',
  })
  @ApiResponse({
    status: 404,
    description: 'Company not found.',
  })
  async getCompanyById(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ data: TransportCompanyResponse }> {
    const result = await this.service.getCompanyById(id);

    if (!result) {
      throw new NotFoundException(`Company with id = ${id} not found.`);
    }

    return { data: result };
  }

  // A company admin (TRANSPORT_COMPANY realm) changes only their own company,
  // e.g. to add its bank details; the service checks the company (decisions 2026-12-24).
  @Patch('update/:id')
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Update company status' })
  @ApiBody({
    type: UpdateTransportCompanyStatusDTO,
  })
  @ApiParam({ name: 'id', description: 'Company ID', type: String })
  @ApiResponse({
    status: 200,
    description: 'Company status updated successfully',
    schema: {
      example: {
        success: true,
        message: 'Company status updated successfully',
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Bad request',
    schema: {
      example: { success: false, message: 'Company update failed' },
    },
  })
  @RequireAccess(
    [REALM.SYSTEM, REALM.TRANSPORT_COMPANY],
    [ROLE.SUPER_ADMIN, ROLE.COMPANY_ADMIN],
  )
  @ApiOperation({ summary: 'Update transport company' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    type: CreateTransportCompanyDTO,
    description: 'Company information with logo',
  })
  @ApiResponse({ status: 200, description: 'Company updated successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @UseInterceptors(
    FileInterceptor('logo', {
      storage: diskStorage({
        destination: './uploads/logos',
        filename: (req, file, callback) => {
          const uniqueSuffix =
            Date.now() + '-' + Math.round(Math.random() * 1e9);
          const ext = extname(file.originalname);
          callback(null, `${uniqueSuffix}${ext}`);
        },
      }),
      fileFilter: (req, file, callback) => {
        if (!file.originalname.match(/\.(jpg|jpeg|png|gif|webp)$/)) {
          return callback(
            new BadRequestException('Only image files are allowed!'),
            false,
          );
        }
        callback(null, true);
      },
      limits: {
        fileSize: 5 * 1024 * 1024,
      },
    }),
  )
  async updateTransportCompany(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() data: UpdateTransportCompanyDTO,
  ): Promise<{ success: boolean; message: string }> {
    return await this.service.updateTransportCompany(id, data, file, actor);
  }

  // Approving, rejecting and suspending companies is a platform decision (F14).
  @Patch('status/:id')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  async updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() statusDto: UpdateTransportCompanyStatusDTO,
  ): Promise<CompanyStatusResult> {
    const { status, reason, rejectionReason, notifyAdmin } = statusDto;
    if (reason && rejectionReason && reason !== rejectionReason) {
      throw new BadRequestException(
        'Send the reason as reason or rejectionReason, not two different ones.',
      );
    }
    return await this.service.updateStatus(id, status, actor, {
      reason: reason ?? rejectionReason,
      notifyAdmin: notifyAdmin ?? false,
    });
  }

  // The Manage Company page's status history: creation and every status change.
  @Get(':id/status-history')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary:
      "A company's status history, newest first: its creation and each status change, with the reason and who made it",
  })
  @ApiParam({ name: 'id', description: 'Company ID', type: String })
  @ApiResponse({ status: 404, description: 'Company not found.' })
  async statusHistory(@Param('id', ParseUUIDPipe) id: string) {
    return { data: await this.service.statusHistory(id) };
  }

  // F43 (AD02): the company's commission is a platform decision.
  @Patch('commission/:id')
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({
    summary:
      "Set a company's commission: a percent of each seat fare or ETB per seat; applies to bookings paid afterwards (F43)",
  })
  async updateCommission(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: UserActor,
    @Body() data: UpdateCompanyCommissionDTO,
  ) {
    return {
      data: await this.service.updateCommission(id, data, actor),
    };
  }

  // Only a super admin creates companies (F14).
  @Post()
  @RequireAccess([REALM.SYSTEM], [ROLE.SUPER_ADMIN])
  @ApiOperation({ summary: 'Create transport company' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    type: CreateTransportCompanyDTO,
    description: 'Company information with logo',
  })
  @ApiResponse({ status: 201, description: 'Company created successfully' })
  @ApiResponse({ status: 400, description: 'Bad request' })
  @UseInterceptors(
    // The logo (an image) and up to 10 verification documents (images or PDF).
    FileFieldsInterceptor(
      [
        { name: 'logo', maxCount: 1 },
        { name: 'documents', maxCount: MAX_COMPANY_DOCUMENTS },
      ],
      {
        storage: diskStorage({
          destination: './uploads/logos',
          filename: (req, file, callback) => {
            const uniqueSuffix =
              Date.now() + '-' + Math.round(Math.random() * 1e9);
            const ext = extname(file.originalname);
            callback(null, `${uniqueSuffix}${ext}`);
          },
        }),
        fileFilter: (req, file, callback) => {
          const allowed =
            file.fieldname === 'documents'
              ? /\.(jpg|jpeg|png|gif|webp|pdf)$/i
              : /\.(jpg|jpeg|png|gif|webp)$/i;
          if (!allowed.test(file.originalname)) {
            return callback(
              new BadRequestException(
                file.fieldname === 'documents'
                  ? 'Documents must be images or PDF files.'
                  : 'Only image files are allowed!',
              ),
              false,
            );
          }
          callback(null, true);
        },
        limits: {
          fileSize: 5 * 1024 * 1024,
        },
      },
    ),
  )
  async create(
    @CurrentUser() actor: UserActor,
    @UploadedFiles()
    files: { logo?: Express.Multer.File[]; documents?: Express.Multer.File[] },
    @Body() body: CreateTransportCompanyDTO,
  ) {
    // The JWT user has `userId`; `sub` did not exist, so nothing was recorded.
    const result = await this.service.create(
      actor,
      body,
      files?.logo?.[0],
      files?.documents ?? [],
    );

    return result;
  }
}
