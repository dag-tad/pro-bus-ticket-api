import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { LoginDTO } from '../dto/loing.dto';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import axios from 'axios';
import { randomInt, randomBytes } from 'crypto';
import { REDIS_CLIENT } from '../redis/redis.provider';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import {
  UserCompanyDetail,
  UserPublicRow,
  toUserCompanyDetail,
  userCompanySelect,
  userPublicSelect,
} from '../prisma/selects';

/**
 * Columns kept out of access-token claims. fanNumber was added during the Prisma
 * port (D7: no user secrets in what the client receives).
 */
const NON_CLAIM_COLUMNS = new Set([
  'password',
  'passwordHistory',
  'enabled',
  'enable2FA',
  'lastLogin',
  'fanNumber',
  'id',
]);

function accessTokenClaims(user: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(user).filter(([key]) => !NON_CLAIM_COLUMNS.has(key)),
  );
}

export function generateOtp(length = 6): string {
  let otp = '';
  for (let i = 0; i < length; i++) {
    otp += randomInt(0, 10).toString();
  }
  return otp;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private jwtService: JwtService,
    @Inject(REDIS_CLIENT)
    private readonly redis: Redis,
  ) {}

  async getMe(id: string): Promise<UserCompanyDetail> {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: userCompanySelect,
    });

    if (!user) {
      throw new NotFoundException(`User with id = ${id} not found.`);
    }

    return toUserCompanyDetail(user, true);
  }

  async login(
    loginDTO: LoginDTO,
  ): Promise<
    | { accessToken: string; refreshToken: string; success: boolean }
    | { success: boolean }
    | HttpException
  > {
    const user = await this.prisma.user.findUnique({
      where: { phone: loginDTO.phone },
    });

    if (!user) {
      throw new UnauthorizedException('Incorrect credentials.');
    }

    if (!user.enabled) {
      throw new UnauthorizedException(
        'Your account has been blocked. Please contact the administrator.',
      );
    }

    const loginAttemptKey = `auth:login-attempt-count:user:${user.id}`;
    const temporaryLockKey = `auth:temporary-lock:user:${user.id}`;
    const blockUserKey = `auth:block-user:user:${user.id}`;

    const temporaryLocked = (await this.redis.get(
      temporaryLockKey,
    )) as unknown as boolean;

    const loginAttemptCount = await this.redis.incr(loginAttemptKey);
    this.redis.expire(loginAttemptKey, 180);

    if (temporaryLocked) {
      throw new UnauthorizedException(
        'You are temporarly locked. Please try again later.',
      );
    }

    const passwordMatched = await bcrypt.compare(
      loginDTO.password,
      // a null password fails the comparison, as it did under TypeORM
      user.password as string,
    );

    if (passwordMatched) {
      const sub = user.id;
      const payload = accessTokenClaims(user);

      const jti = randomBytes(64).toString('hex');

      const refreshToken = this.jwtService.sign(
        {
          sub,
          jti,
          purpose: 'refreshToken',
        },
        { expiresIn: '7d', secret: process.env.JWT_REFRESH_SECRET },
      );

      const loginToken = this.jwtService.sign(
        {
          sub,
          ...payload,
          purpose: 'accessToken',
        },
        { expiresIn: '10m' },
      );

      // save refreshToken on redis.
      await this.redis.set(
        `auth:refreshToken:user:${sub}`,
        refreshToken,
        'EX',
        604800,
      );

      if (user.enable2FA) {
        const otp = generateOtp();

        // save accessToken on redis
        await this.redis.set(
          `auth:accessToken:user:${sub}`,
          loginToken,
          'EX',
          500,
        );
        // save otp on redis
        await this.redis.set(`auth:otp:user:${sub}`, otp, 'EX', 300);
        const url = process.env.SMS_URL!;
        const sender_short_code = process.env.SMS_SHORT_CODE!;
        const message = `Your one time password is ${otp}. Use this to login`;
        await axios.post(
          url,
          {
            sender: sender_short_code,
            to: user.phone,
            message,
          },
          {
            headers: {
              Authorization: process.env.SMS_AUTHORIZATION,
            },
          },
        );

        return {
          accessToken: this.jwtService.sign(
            { sub, purpose: 'otp' },
            { expiresIn: '3m' },
          ),
          refreshToken: refreshToken,
          success: true,
        };
      }

      await this.redis.del(loginAttemptKey);
      await this.redis.del(temporaryLockKey);
      await this.redis.del(blockUserKey);

      return {
        accessToken: loginToken,
        refreshToken: refreshToken,
        success: true,
      };
    } else {
      const userBlocked = (await this.redis.get(
        blockUserKey,
      )) as unknown as boolean;
      if (loginAttemptCount === 3 && !temporaryLocked && !userBlocked) {
        await this.redis.set(temporaryLockKey, 'true');
        await this.redis.expire(temporaryLockKey, 60);

        await this.redis.set(blockUserKey, 'true');

        await this.redis.set(loginAttemptKey, 0);

        throw new UnauthorizedException(
          'You are temporarly locked. Please try again later.',
        );
      } else if (loginAttemptCount === 5 && userBlocked) {
        await this.prisma.user.update({
          where: { id: user.id },
          data: { enabled: false, lockedReason: 'Too many login attempt' },
        });

        throw new UnauthorizedException(
          'Your account has been blocked. Please contact the administrator.',
        );
      }

      if (loginAttemptCount === 3) {
        await this.redis.expire(loginAttemptKey, 500);
      } else if (loginAttemptCount === 5) {
      }
      throw new UnauthorizedException('Invalid phone number or password');
    }
  }

  async verifyOTP(
    userId: string,
    otp: number,
  ): Promise<{ accessToken: string; refreshToken: string } | HttpException> {
    const savedOtp = await this.redis.get(`auth:otp:user:${userId}`);
    const refreshToken = await this.redis.get(
      `auth:refreshToken:user:${userId}`,
    );
    if (!savedOtp) {
      return new UnauthorizedException();
    }

    if (Number(savedOtp) !== otp) {
      return new UnauthorizedException();
    }

    const savedAccessToken = await this.redis.get(
      `auth:accessToken:user:${userId}`,
    );

    if (!savedAccessToken) {
      return new UnauthorizedException();
    }

    await this.redis.del(`auth:otp:user:${userId}`);
    await this.redis.del(`auth:accessToken:user:${userId}`);

    return {
      accessToken: savedAccessToken as string,
      refreshToken: refreshToken as string,
    };
  }

  async findOne(email: string): Promise<UserPublicRow> {
    const user = await this.prisma.user.findFirst({
      where: { email },
      select: userPublicSelect,
    });

    if (!user) {
      throw new UnauthorizedException('Could not find user');
    }

    return user;
  }

  async refreshToken(
    id: string,
  ): Promise<{ accessToken: string; refreshToken: string } | HttpException> {
    const user = await this.prisma.user.findUnique({ where: { id } });

    if (!user) {
      return new UnauthorizedException('Refresh token revoked or expired');
    }

    const jti = randomBytes(64).toString('hex');

    const sub = user.id;
    const payload = accessTokenClaims(user);

    const refreshToken = this.jwtService.sign(
      {
        sub,
        jti,
        purpose: 'refreshToken',
      },
      { expiresIn: '7d', secret: process.env.JWT_REFRESH_SECRET },
    );

    const accessToken = this.jwtService.sign(
      {
        sub,
        ...payload,
        purpose: 'accessToken',
      },
      { expiresIn: '5m' },
    );

    // save refreshToken on redis
    await this.redis.set(
      `auth:refreshToken:user:${sub}`,
      refreshToken,
      'EX',
      604800,
    );

    return { refreshToken: refreshToken, accessToken: accessToken };
  }

  async changePassword(
    id: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ message: string } | HttpException> {
    const user = await this.prisma.user.findUnique({ where: { id } });

    if (!user) {
      return new UnauthorizedException();
    }

    // check if the user has been using the new password previously
    const passwordHistor = user.passwordHistory;

    for (const oldHash of passwordHistor) {
      const match = await bcrypt.compare(newPassword, oldHash);

      if (match) {
        return new BadRequestException('You cannot reuse an old password');
      }
    }

    const passwordMatched = await bcrypt.compare(
      currentPassword.trim(),
      // a null password fails the comparison, as it did under TypeORM
      user.password as string,
    );

    if (!passwordMatched) {
      return new BadRequestException('Invalid current password');
    }

    const salt = await bcrypt.genSalt();
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    const history = Array.isArray(user.passwordHistory)
      ? user.passwordHistory
      : [];

    const newPasswordHistory = [hashedPassword, ...history].slice(
      0,
      parseInt(process.env.MAX_PASSWORD_HISTORY || '7'),
    );

    await this.prisma.user.update({
      where: { id },
      data: {
        password: hashedPassword,
        passwordHistory: newPasswordHistory,
        passwordSet: true,
      },
    });

    return { message: 'your password is successfully changed' };
  }

  async resetPasswordRequest(
    phone: string,
  ): Promise<{ message: string } | HttpException> {
    const user = await this.prisma.user.findUnique({ where: { phone } });

    if (!user) {
      return new UnauthorizedException(`${phone} is not registered`);
    }

    const otp = generateOtp();
    const url = process.env.SMS_URL!;
    const sender_short_code = process.env.SMS_SHORT_CODE!;
    const message = `Your one time password is ${otp}. Use this to reset your password`;

    // save otp on redis
    await this.redis.set(
      `auth:reset-password-otp:user:${user.id}`,
      otp,
      'EX',
      300,
    );

    // this should be removed from here and be included in the notification service
    await axios.post(
      url,
      {
        sender: sender_short_code,
        to: user.phone,
        message,
      },
      {
        headers: {
          Authorization: process.env.SMS_AUTHORIZATION,
        },
      },
    );

    return { message: 'OTP sent successfully' };
  }

  async VerifyResetPasswordRequest(
    password: string,
    phone: string,
    otp: string,
  ): Promise<{ message: string } | HttpException> {
    const user = await this.prisma.user.findUnique({ where: { phone } });

    if (!user) {
      return new UnauthorizedException(
        `${phone} is not registered registered phone number`,
      );
    }

    const savedOtp = await this.redis.get(
      `auth:reset-password-otp:user:${user.id}`,
    );

    if (!savedOtp) {
      return new UnauthorizedException(`OTP expired`);
    }

    if (String(savedOtp) !== otp) {
      return new UnauthorizedException('Incorrect OTP');
    }

    // check if the user has been using the new password previously
    const passwordHistor = user.passwordHistory;

    for (const oldHash of passwordHistor) {
      const match = await bcrypt.compare(password, oldHash);

      if (match) {
        throw new BadRequestException('You cannot reuse an old password');
      }
    }

    const salt = await bcrypt.genSalt();
    const hashedPassword = await bcrypt.hash(password, salt);

    const history = Array.isArray(user.passwordHistory)
      ? user.passwordHistory
      : [];

    const newPasswordHistory = [hashedPassword, ...history].slice(
      0,
      parseInt(process.env.MAX_PASSWORD_HISTORY || '7'),
    );

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        passwordHistory: newPasswordHistory,
        passwordSet: true,
      },
    });

    return { message: 'your password is successfully changed' };
  }

  async logout(id: string): Promise<{ message: string }> {
    await this.redis.del(`auth:refreshToken:user:${id}`);

    return { message: 'signed out successfully.' };
  }
}
