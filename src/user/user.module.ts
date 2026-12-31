import { Module } from '@nestjs/common';
import { UserController } from './user.controller';
import { UserService } from './user.service';
import { JwtModule } from '@nestjs/jwt';
import { PassengerProfileController } from './passenger-profile.controller';
import { PassengerProfileService } from './passenger-profile.service';

@Module({
  imports: [
    JwtModule.register({
      secret: process.env.JWT_SECRET,
      signOptions: {
        expiresIn: '1d',
      },
    }),
  ],
  controllers: [UserController, PassengerProfileController],
  providers: [UserService, PassengerProfileService],
  exports: [UserService],
})
export class UserModule {}
