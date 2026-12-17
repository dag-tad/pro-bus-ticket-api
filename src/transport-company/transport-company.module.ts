import { Module } from '@nestjs/common';
import { ImageUploader } from './cloudinary.config';
import { TransportCompanyService } from './transport-company.service';
import { TransportCompanyController } from './transport-company.controller';

// PrismaService comes from the global PrismaModule.
@Module({
  controllers: [TransportCompanyController],
  providers: [TransportCompanyService, ImageUploader],
  exports: [TransportCompanyService, ImageUploader],
})
export class TransportCompanyModule {}
