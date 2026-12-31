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
import { AuthService, MOBILE_REFUSED_ROLES } from './auth.service';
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
import {
  type AuthUser,
  CurrentUser,
} from 'src/decorators/current-user.decorator';
import type { User } from 'src/generated/prisma/client';

/** A mobile sign-in that started a session. */
type MobileTokens = {
  status: 'signed-in';
  accessToken: string;
  refreshToken: string;
};

/** A mobile sign-in: a session, or a code to send to /auth/mobile/verify-otp. */
type MobileSignIn =
  | MobileTokens
  | { status: 'code-required'; otpToken: string };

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
    @CurrentUser() user: AuthUser,
  ): Promise<{ message: string } | HttpException> {
    // Ends only this device's session (sessions.ts).
    return await this.authService.logout(user.userId, user.sid);
  }

  /*
   * The mobile app's sign-in routes. They do what the routes above do, but
   * return the tokens in the body instead of cookies: the app keeps them in
   * the device's secure storage and sends them as Authorization: Bearer.
   * It renews with POST /auth/refresh-token (Bearer refresh token) and signs
   * out with POST /auth/logout (Bearer access token).
   */

  @Post('mobile/login')
  @ApiOperation({
    summary:
      'Mobile sign-in: tokens in the body, or an OTP token when a code is required',
  })
  async mobileLogin(@Body() loginDTO: LoginDTO): Promise<MobileSignIn> {
    // Refusals are thrown (401/403/429/503); a returned result is a success.
    // Super admins and company admins are refused (403): they use the web portal.
    const result = await this.authService.login(loginDTO, {
      refuseRoles: MOBILE_REFUSED_ROLES,
    });

    // 2FA (F17): the OTP token is accepted only by /auth/mobile/verify-otp.
    if ('otpToken' in result) {
      return { status: 'code-required', otpToken: result.otpToken };
    }
    return {
      status: 'signed-in',
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
    };
  }

  @Post('mobile/verify-otp')
  @UseGuards(OTPVerifyJWTGuard)
  @ApiOperation({
    summary: 'Mobile 2FA code (Bearer OTP token): tokens in the body',
  })
  async mobileVerifyOTP(
    @Body() otpDto: VerifyOtpDTO,
    @CurrentUser('userId') userId: string,
  ): Promise<MobileTokens> {
    const tokens = await this.authService.verifyOTP(userId, otpDto.otp, {
      refuseRoles: MOBILE_REFUSED_ROLES,
    });
    return { status: 'signed-in', ...tokens };
  }

  @Post('mobile/register/confirm')
  @ApiOperation({
    summary: 'Mobile passenger sign-up, step 2: tokens in the body (F28)',
  })
  async mobileRegisterConfirm(
    @Body() body: RegisterConfirmDto,
  ): Promise<MobileTokens> {
    const tokens = await this.authService.registerConfirm(body, 'mobile');
    return { status: 'signed-in', ...tokens };
  }

  @Post('mobile/change-password')
  @UseGuards(AccessTokenJWTGuard)
  @AllowPendingPassword()
  @RequireAccess(['*'], ['*'])
  @ApiOperation({
    summary:
      'Mobile password change: ends every session; tokens for a new one in the body',
  })
  async mobileChangePassword(
    @Body() changePasswordDTO: ChangePasswordDto,
    @CurrentUser('userId') userId: string,
  ): Promise<MobileTokens & { message: string }> {
    const result = await this.authService.changePassword(
      userId,
      changePasswordDTO.currentPassword,
      changePasswordDTO.newPassword,
    );
    return { status: 'signed-in', message: result.message, ...result.tokens };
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
    const tokens = await this.authService.registerConfirm(body, 'web');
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
