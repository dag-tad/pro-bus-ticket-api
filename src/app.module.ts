import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from './auth/auth.module';
import { UserModule } from './user/user.module';
import { RedisModule } from './redis/redis.module';

import configuration from './config/configuration';
// import { RabbitMQModule } from './rabbitmq/rabbitmq.module';
import { BusModule } from './bus/bus.module';
import { AccessGuard } from './auth/guard/access.guard';
import { TransportCompanyService } from './transport-company/transport-company.service';
import { TransportCompanyController } from './transport-company/transport-company.controller';
import { TransportCompanyModule } from './transport-company/transport-company.module';
import { CityModule } from './city/city.module';
import { TerminalsController } from './terminals/terminals.controller';
import { TerminalsService } from './terminals/terminals.service';
import { TerminalsModule } from './terminals/terminals.module';
import { RouteService } from './route/route.service';
import { RouteController } from './route/route.controller';
import { RouteModule } from './route/route.module';
import { DriverController } from './driver/driver.controller';
import { DriverService } from './driver/driver.service';
import { DriverModule } from './driver/driver.module';
import { TripModule } from './trip/trip.module';
import { BookingModule } from './booking/booking.module';
import { CancellationPolicyModule } from './cancellation-policy/cancellation-policy.module';
import { PrismaModule } from './prisma/prisma.module';
import { PlatformFeeModule } from './platform-fee/platform-fee.module';
import { NotificationModule } from './notification/notification.module';
import { RatingModule } from './rating/rating.module';
import { ReportModule } from './report/report.module';
import { PrismaExceptionFilter } from './common/prisma-exception.filter';

@Module({
  imports: [
    ConfigModule.forRoot({
      envFilePath: `.env.${process.env.NODE_ENV || 'development'}`,
      isGlobal: true,
      load: [configuration],
    }),
    // Timed jobs (expired seat holds, F07; SMS retries, F44).
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    UserModule,
    BusModule,
    RouteModule,
    RedisModule,
    TransportCompanyModule,
    CityModule,
    TerminalsModule,
    DriverModule,
    TripModule,
    BookingModule,
    CancellationPolicyModule,
    PlatformFeeModule,
    // SMS records, retries and broadcasts (F44).
    NotificationModule,
    RatingModule,
    ReportModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // Prisma errors no service handled: 409/404/400, else a plain 500 (F24).
    { provide: APP_FILTER, useClass: PrismaExceptionFilter },
  ],
})
export class AppModule {}
