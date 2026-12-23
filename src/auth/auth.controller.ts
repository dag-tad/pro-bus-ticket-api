import { AllowPendingPassword } from 'src/decorators/allow-pending-password.decorator';
import {
  Body,
  Controller,
  Get,
  HttpException,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { LoginDTO } from '../dto/loing.dto';
import { AuthService } from './auth.service';
import { VerifyOtpDTO } from '../dto/verify-otp.dto';
import { OTPVerifyJWTGuard } from './guard/otp-verify-jwt.guard';
import { RefreshJwtAuthGuard } from './guard/refresh-token-jwt.guard';
import { AccessTokenJWTGuard } from './guard/access-token-jwt.guard';
import { ChangePasswordDto } from '../dto/change-password.dto';
import { RequestResetPasswordDto } from '../dto/request-reset-password.dto';
import { VerifyResetPasswordDto } from '../dto/verify-reset-password.dto';
import { RegisterConfirmDto, RegisterRequestDto } from '../dto/register.dto';
import { ApiBody, ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Response } from 'express';
import { RequireAccess } from 'src/decorators/access.decorator';
import { type AuthUser, CurrentUser } from 'src/decorators/current-user.decorator';
import type { User } from 'src/generated/prisma/client';

const sameSite: 'lax' | 'none' =
  process.env.NODE_ENV === 'development' ? 'lax' : 'none';

const cookieOptions = (maxAge: number) => ({
  httpOnly: true,
  secure: true, // process.env.NODE_ENV === 'production',
  sameSite,
  maxAge,
  path: '/',
});

/** Sets the session cookies: access token 15 minutes, refresh token 7 days. */
function setSessionCookies(
  response: Response,
  tokens: { accessToken: string; refreshToken: string },
) {
  response.cookie(
    'access_token',
    tokens.accessToken,
    cookieOptions(15 * 60 * 1000),
  );
  response.cookie(
    'refresh_token',
    tokens.refreshToken,
    cookieOptions(7 * 24 * 60 * 60 * 1000),
  );
}

@Controller('auth')
export class AuthController {
  constructor(
    private jwtService: JwtService,
    private authService: AuthService,
  ) {}

  @Post('login')
  @ApiOperation({ summary: 'Authenticate user' })
  @ApiBody({ type: LoginDTO })
  @ApiResponse({
    status: 200,
    description: 'Success',
    schema: {
      type: 'object',
      properties: {
        access_token: { type: 'string' },
        refresh_token: { type: 'string' },
      },
    },
  })
  @ApiResponse({ status: 404, description: 'User not found' })
  async login(
    @Body() loginDTO: LoginDTO,
    @Res({ passthrough: true }) response: Response,
  ) {
    // Refusals are thrown (401/429/503); a returned result is a success.
    const result = await this.authService.login(loginDTO);

    // 2FA (F17): only the OTP token, in the access_token cookie where the
    // frontend looks for it. It is refused everywhere but /auth/verify-otp,
    // and no refresh token exists until the code is verified.
    if ('otpToken' in result) {
      response.cookie(
        'access_token',
        result.otpToken,
        cookieOptions(5 * 60 * 1000),
      );
      return { success: true };
    }

    if ('accessToken' in result && 'refreshToken' in result) {
      setSessionCookies(response, result);

      return {
        success: true,
      };
    }
  }

  @Get('me')
  @UseGuards(AccessTokenJWTGuard)
  @AllowPendingPassword()
  @RequireAccess(['*'], ['*'])
  async me(@CurrentUser('userId') id: string) {
    return await this.authService.getMe(id);
  }

  @Post('verify-otp')
  @UseGuards(OTPVerifyJWTGuard)
  async verifyOTP(
    @Body() otpDto: VerifyOtpDTO,
    @CurrentUser('userId') userId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ success: boolean }> {
    const tokens = await this.authService.verifyOTP(userId, otpDto.otp);
    setSessionCookies(response, tokens);
    return { success: true };
  }

  @Post('refresh-token')
  @UseGuards(RefreshJwtAuthGuard)
  async refreshToken(
    @Req() req: { user: { sub: string; token: string } },
  ): Promise<{ accessToken: string; refreshToken: string } | HttpException> {
    const { sub, token } = req.user;

    return await this.authService.refreshToken(sub, token);
  }

  @Post('change-password')
  @UseGuards(AccessTokenJWTGuard)
  @AllowPendingPassword()
  @RequireAccess(['*'], ['*'])
  async changePassword(
    @Body() changePasswordDTO: ChangePasswordDto,
    @CurrentUser() user: AuthUser,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ message: string }> {
    const { userId } = user;

    // Refusals are thrown (F24).
    const result = await this.authService.changePassword(
      userId.toString(),
      changePasswordDTO.currentPassword,
      changePasswordDTO.newPassword,
    );

    // The old session has ended (F18): the caller continues on a new one.
    setSessionCookies(response, result.tokens);
    return { message: result.message };
  }

  @Post('logout')
  @UseGuards(AccessTokenJWTGuard)
  @AllowPendingPassword()
  @RequireAccess(['*'], ['*'])
  async logout(
    @CurrentUser('userId') userId: string,
  ): Promise<{ message: string } | HttpException> {

    return await this.authService.logout(userId);
  }

  @Post('register/request')
  @ApiOperation({
    summary: 'Passenger sign-up, step 1: send a code to the phone (F28)',
  })
  async registerRequest(
    @Body() body: RegisterRequestDto,
  ): Promise<{ message: string }> {
    return await this.authService.registerRequest(body.phone);
  }

  @Post('register/confirm')
  @ApiOperation({
    summary:
      'Passenger sign-up, step 2: code, name and password; starts a session (F28)',
  })
  async registerConfirm(
    @Body() body: RegisterConfirmDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ success: boolean }> {
    const tokens = await this.authService.registerConfirm(body);
    setSessionCookies(response, tokens);
    return { success: true };
  }

  @Post('reset-password-request')
  @ApiOperation({ summary: 'Reset user password' })
  @ApiBody({ type: RequestResetPasswordDto })
  @ApiResponse({
    status: 200,
    description: 'Success',
    schema: {
      type: 'object',
      properties: {
        access_token: { type: 'string' },
        refresh_token: { type: 'string' },
      },
    },
  })
  async resetPasswordRequest(
    @Body() body: RequestResetPasswordDto,
  ): Promise<{ message: string } | HttpException> {
    return await this.authService.resetPasswordRequest(body.phone);
  }

  @Post('confirm-reset-password-request')
  async verifyResetPasswordRequest(
    @Body() body: VerifyResetPasswordDto,
  ): Promise<{ message: string } | HttpException> {
    return await this.authService.VerifyResetPasswordRequest(
      body.newPassword,
      body.phone,
      body.otp,
    );
  }
}
