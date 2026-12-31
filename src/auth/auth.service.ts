import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { LoginDTO } from '../dto/loing.dto';
import * as bcrypt from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomInt, randomBytes, timingSafeEqual } from 'crypto';
import { REDIS_CLIENT } from '../redis/redis.provider';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { sendAndLog } from 'src/notification/outbox';
import { Prisma, type User } from '../generated/prisma/client';
import { Realm, Role } from '../generated/prisma/enums';
import { staffAssignment } from '../user/staff-assignment';
import { needsSignInCode } from './two-step';
import { type ConsentChannel, recordSignUpConsents } from './consent';
import {
  normalizeEthiopianPhone,
  phoneSpellings,
} from '../common/ethiopian-phone';
import {
  MeDetail,
  UserPublicRow,
  toUserCompanyDetail,
  userCompanySelect,
  userPublicSelect,
} from '../prisma/selects';
import {
  REFRESH_TTL_S,
  currentSessionEpoch,
  endAllSessions,
  loginOtpKey,
  sessionKey,
} from './sessions';

/** The claims of a refresh token (signRefreshToken). */
type RefreshClaims = {
  sub?: string;
  sid?: string;
  epoch?: number;
  purpose?: string;
};

/**
 * The access-token claims (F53, user decision): only what authorization and the web app's
 * routing need. The profile (name, phone, email) is read from /auth/me, not the token.
 */
function accessTokenClaims(user: {
  role: string;
  realm: string;
  companyId: string | null;
  passwordSet: boolean;
}): Record<string, unknown> {
  return {
    role: user.role,
    realm: user.realm,
    companyId: user.companyId,
    passwordSet: user.passwordSet,
  };
}

/** Password reset limits (audit F12). */
const RESET_OTP_TTL_S = 300;
const RESET_MAX_ATTEMPTS_PER_CODE = 5;
const RESET_REQUEST_COOLDOWN_S = 60;
const RESET_MAX_REQUESTS_PER_HOUR = 5;

/** The same reply for every phone number, registered or not (F12). */
const RESET_REQUEST_REPLY =
  'If this phone number is registered, a one-time password has been sent to it.';
const RESET_INVALID_CODE = 'The code is invalid or has expired.';

/**
 * Passenger sign-up (audit F28, user decision): a code by SMS, then the code,
 * name and password. The same limits as a reset (F12). A phone number whose
 * user has no password yet (a passenger user made at booking, F26) is claimed;
 * one that already has an account is told by SMS to log in instead. The reply
 * is the same either way.
 */
const REGISTER_REQUEST_REPLY =
  'A message has been sent to this phone number. Follow it to finish signing up.';
const REGISTER_ALREADY_SMS =
  'This phone number already has an account. Log in, or use Forgot password to set a new password.';
const REGISTER_ACCOUNT_EXISTS = 'This phone number already has an account.';
const registerOtpKey = (phone: string) => `auth:register-otp:phone:${phone}`;
const registerOtpAttemptsKey = (phone: string) =>
  `auth:register-otp-attempts:phone:${phone}`;

type SignUpUser = {
  id: string;
  password: string | null;
  role: string;
  realm: string;
  enabled: boolean;
};

/** A user the sign-up may take over: a passenger with no password yet. */
const claimable = (user: SignUpUser) =>
  user.password === null &&
  user.role === Role.PASSANGER &&
  user.realm === Realm.PASSANGER &&
  user.enabled;

/**
 * Failed logins (audit F20): LOGIN_MAX_FAILURES wrong passwords for one phone
 * number within LOGIN_FAILURE_WINDOW_S lock logins for that number for
 * LOGIN_LOCK_S, registered or not. An account is never disabled for it.
 */
const LOGIN_MAX_FAILURES = 5;
const LOGIN_FAILURE_WINDOW_S = 900;
const LOGIN_LOCK_S = 900;
const LOGIN_INVALID = 'Invalid phone number or password';
const LOGIN_LOCKED = 'Too many failed login attempts. Please try again later.';
const loginFailuresKey = (phone: string) =>
  `auth:login-failures:phone:${phone}`;
const loginLockKey = (phone: string) => `auth:login-lock:phone:${phone}`;

/**
 * Compared against when the phone number is unknown, so the reply takes as
 * long as for a registered number.
 */
const UNKNOWN_USER_HASH = bcrypt.hashSync('unknown-user', 10);

/** Login (2FA) code limits (audit F17). */
const LOGIN_OTP_TTL_S = 300;
const LOGIN_OTP_MAX_ATTEMPTS = 5;
const LOGIN_INVALID_CODE = 'The code is invalid or has expired.';

/** Redis keys of a pending 2FA login (the code itself: sessions.ts loginOtpKey). */
const loginOtpAttemptsKey = (userId: string) =>
  `auth:otp-attempts:user:${userId}`;

/**
 * Refresh token rotation (audit F18), per session (sessions.ts). Only a
 * session's latest refresh token is accepted. The one it replaced still works
 * for REFRESH_GRACE_S seconds, and only to get the same replacement again, so
 * parallel refreshes with one token all end with the same latest token.
 */
const REFRESH_GRACE_S = 30;
const successorKey = (token: string) =>
  `auth:refreshToken:next:${createHash('sha256').update(token).digest('hex')}`;
const REFRESH_REFUSED = 'Refresh token revoked or expired';

/**
 * Roles the mobile app does not serve (user decision 2026-12-31): super admins
 * and company admins work in the web portal. The mobile sign-in routes refuse
 * them before a code is sent or a session is started.
 */
export const MOBILE_REFUSED_ROLES: readonly Role[] = [
  Role.SUPER_ADMIN,
  Role.COMPANY_ADMIN,
];
export const MOBILE_REFUSED =
  'This account uses the Pro-Bus web portal. The mobile app is for passengers, sales people, drivers and conductors.';

/** Options of a sign-in: roles this route does not sign in. */
type SignInOptions = { refuseRoles?: readonly Role[] };

/** Constant-time comparison of two codes. */
function sameCode(expected: string, given: string): boolean {
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(given ?? ''));
  return a.length === b.length && timingSafeEqual(a, b);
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

  async getMe(id: string): Promise<MeDetail> {
    const found = await this.prisma.user.findUnique({
      where: { id },
      select: { ...userCompanySelect, fanNumber: true },
    });

    if (!found) {
      throw new NotFoundException(`User with id = ${id} not found.`);
    }

    const { fanNumber, ...user } = found;
    const me: MeDetail = {
      ...toUserCompanyDetail(user, true),
      lastLogin: user.lastLogin,
      fanNumber,
      ...(await staffAssignment(this.prisma, user)),
    };

    return me;
  }

  /** A sign-in finished (password, or password and code): record when. */
  private async recordSignIn(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { lastLogin: new Date() },
      select: { id: true },
    });
  }

  async login(
    loginDTO: LoginDTO,
    options: SignInOptions = {},
  ): Promise<
    | { accessToken: string; refreshToken: string; success: boolean }
    | { otpToken: string; success: boolean }
  > {
    // One spelling per number (09… / +2519…), so the failure count and the
    // lock cannot be dodged by typing the same number another way.
    const phone = normalizeEthiopianPhone(String(loginDTO.phone ?? ''));

    // A locked number is refused before the password is checked, even the
    // right one; the lock ends by itself.
    if (await this.redis.get(loginLockKey(phone))) {
      throw new HttpException(LOGIN_LOCKED, HttpStatus.TOO_MANY_REQUESTS);
    }

    // Staff accounts keep the number as it was typed when they were created,
    // so match every spelling of it. Two rows can hold the same number in
    // different spellings: the one whose password matches signs in.
    const candidates = await this.prisma.user.findMany({
      where: { phone: { in: phoneSpellings(phone) } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });

    // A user without a password is refused like a wrong password, after the
    // same comparison time (F57: bcrypt throws on a null hash, which was a 500).
    let user: (typeof candidates)[number] | null = null;
    for (const candidate of candidates) {
      if (
        candidate.password &&
        (await bcrypt.compare(loginDTO.password, candidate.password))
      ) {
        user = candidate;
        break;
      }
    }
    if (!candidates.some((candidate) => candidate.password)) {
      await bcrypt.compare(loginDTO.password, UNKNOWN_USER_HASH);
    }
    const passwordMatched = user !== null;

    // Unknown number and wrong password get the same reply (F20).
    if (!user || !passwordMatched) {
      const failuresKey = loginFailuresKey(phone);
      const failures = await this.redis.incr(failuresKey);
      if (failures === 1) {
        await this.redis.expire(failuresKey, LOGIN_FAILURE_WINDOW_S);
      }
      if (failures >= LOGIN_MAX_FAILURES) {
        await this.redis.set(loginLockKey(phone), '1', 'EX', LOGIN_LOCK_S);
        await this.redis.del(failuresKey);
        throw new HttpException(LOGIN_LOCKED, HttpStatus.TOO_MANY_REQUESTS);
      }
      throw new UnauthorizedException(LOGIN_INVALID);
    }

    await this.redis.del(loginFailuresKey(phone));

    // Told only to someone who knows the password.
    if (!user.enabled) {
      throw new UnauthorizedException(
        'Your account has been blocked. Please contact the administrator.',
      );
    }

    // Told only to someone who knows the password, like a blocked account.
    if (options.refuseRoles?.includes(user.role)) {
      throw new ForbiddenException(MOBILE_REFUSED);
    }

    // Sales people always get the code, whatever enable2FA says (two-step.ts).
    if (needsSignInCode(user)) {
      // No session yet (F17): only a short-lived token that can do nothing
      // but verify the code sent to the user's phone.
      const otp = generateOtp();
      await this.redis.set(loginOtpKey(user.id), otp, 'EX', LOGIN_OTP_TTL_S);
      await this.redis.del(loginOtpAttemptsKey(user.id));

      // F44: recorded without the code.
      const sent = await sendAndLog(
        this.prisma,
        'code',
        user.phone,
        `Your one time password is ${otp}. Use this to login`,
      );
      if (!sent) {
        await this.redis.del(loginOtpKey(user.id));
        throw new ServiceUnavailableException(
          'The login code could not be sent. Please try again.',
        );
      }

      return {
        otpToken: this.jwtService.sign(
          { sub: user.id, purpose: 'otp' },
          { expiresIn: LOGIN_OTP_TTL_S },
        ),
        success: true,
      };
    }

    await this.recordSignIn(user.id);
    return { ...(await this.startSession(user)), success: true };
  }

  /**
   * Second login step (F17): the code sent at login, at most
   * LOGIN_OTP_MAX_ATTEMPTS tries, single use. Starts the session.
   */
  async verifyOTP(
    userId: string,
    otp: string,
    options: SignInOptions = {},
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const codeKey = loginOtpKey(userId);
    const attemptsKey = loginOtpAttemptsKey(userId);

    const savedOtp = await this.redis.get(codeKey);
    if (!savedOtp) {
      throw new UnauthorizedException(LOGIN_INVALID_CODE);
    }

    const attempts = await this.redis.incr(attemptsKey);
    await this.redis.expire(attemptsKey, LOGIN_OTP_TTL_S);

    if (attempts > LOGIN_OTP_MAX_ATTEMPTS || !sameCode(savedOtp, otp)) {
      if (attempts >= LOGIN_OTP_MAX_ATTEMPTS) {
        await this.redis.del(codeKey, attemptsKey);
      }
      throw new UnauthorizedException(LOGIN_INVALID_CODE);
    }

    // Single use: only the request that removes the code goes on.
    const removed = await this.redis.del(codeKey);
    await this.redis.del(attemptsKey);
    if (removed !== 1) {
      throw new UnauthorizedException(LOGIN_INVALID_CODE);
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || !user.enabled) {
      throw new UnauthorizedException(LOGIN_INVALID_CODE);
    }
    // A code asked for through the web sign-in cannot open a mobile session.
    if (options.refuseRoles?.includes(user.role)) {
      throw new ForbiddenException(MOBILE_REFUSED);
    }

    await this.recordSignIn(user.id);
    return this.startSession(user);
  }

  /**
   * Starts a new session (one device, sessions.ts): issues an access and a
   * refresh token for a new session id and keeps the refresh token in Redis.
   * The user's other sessions are left as they are.
   */
  private async startSession(
    user: User,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const sub = user.id;
    const sid = randomBytes(16).toString('hex');
    const epoch = await currentSessionEpoch(this.redis, sub);

    const refreshToken = this.signRefreshToken(sub, sid, epoch);
    const accessToken = this.signAccessToken(user, sid, '10m');

    await this.redis.set(
      sessionKey(sub, sid),
      refreshToken,
      'EX',
      REFRESH_TTL_S,
    );

    return { accessToken, refreshToken };
  }

  private signAccessToken(
    user: User,
    sid: string,
    expiresIn: '5m' | '10m',
  ): string {
    return this.jwtService.sign(
      {
        sub: user.id,
        sid,
        ...accessTokenClaims(user),
        purpose: 'accessToken',
      },
      { expiresIn },
    );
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

  /** The claims of a refresh token with a valid signature, or null. */
  private readRefreshToken(token: string): RefreshClaims | null {
    try {
      return this.jwtService.verify<RefreshClaims>(token, {
        secret: process.env.JWT_REFRESH_SECRET,
      });
    } catch {
      return null;
    }
  }

  /**
   * Issues a new access token for the refresh token presented (F18), within
   * its session. The session's latest token is rotated; the token it replaced
   * gets the same replacement for REFRESH_GRACE_S seconds. Any other token, a
   * token from before the user's sessions were all ended, a token without a
   * session (issued before 2026-12-29), or a disabled account is refused.
   */
  async refreshToken(
    id: string,
    presented: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const claims = presented ? this.readRefreshToken(presented) : null;
    const sid = claims?.sid;
    if (
      !claims ||
      claims.purpose !== 'refreshToken' ||
      claims.sub !== id ||
      !sid ||
      typeof claims.epoch !== 'number'
    ) {
      throw new UnauthorizedException(REFRESH_REFUSED);
    }

    const user = await this.prisma.user.findUnique({ where: { id } });

    if (!user || !user.enabled) {
      await this.redis.del(sessionKey(id, sid));
      throw new UnauthorizedException(REFRESH_REFUSED);
    }

    if (claims.epoch !== (await currentSessionEpoch(this.redis, id))) {
      await this.redis.del(sessionKey(id, sid));
      throw new UnauthorizedException(REFRESH_REFUSED);
    }

    const current = await this.redis.get(sessionKey(id, sid));
    if (!current) {
      throw new UnauthorizedException(REFRESH_REFUSED);
    }

    let refreshToken: string | null = null;
    if (current === presented) {
      // The first request to replace this token wins; the others reuse its result.
      const candidate = this.signRefreshToken(user.id, sid, claims.epoch);
      const won = await this.redis.set(
        successorKey(presented),
        candidate,
        'EX',
        REFRESH_GRACE_S,
        'NX',
      );
      if (won) {
        await this.redis.set(
          sessionKey(user.id, sid),
          candidate,
          'EX',
          REFRESH_TTL_S,
        );
        refreshToken = candidate;
      } else {
        refreshToken = await this.redis.get(successorKey(presented));
      }
    } else {
      // The token just replaced: only its replacement, and only while current.
      const successor = await this.redis.get(successorKey(presented));
      if (successor && successor === current) refreshToken = successor;
    }

    if (!refreshToken) {
      throw new UnauthorizedException(REFRESH_REFUSED);
    }

    const accessToken = this.signAccessToken(user, sid, '5m');

    return { refreshToken, accessToken };
  }

  private signRefreshToken(sub: string, sid: string, epoch: number): string {
    return this.jwtService.sign(
      {
        sub,
        sid,
        epoch,
        jti: randomBytes(64).toString('hex'),
        purpose: 'refreshToken',
      },
      { expiresIn: '7d', secret: process.env.JWT_REFRESH_SECRET },
    );
  }

  /**
   * Changes the caller's password and replaces their session (F18): the old
   * refresh token stops working and the caller gets new tokens, whose claims
   * show the password as set.
   */
  async changePassword(
    id: string,
    currentPassword: string,
    newPassword: string,
  ): Promise<{
    message: string;
    tokens: { accessToken: string; refreshToken: string };
  }> {
    const user = await this.prisma.user.findUnique({ where: { id } });

    if (!user) {
      throw new UnauthorizedException();
    }

    // check if the user has been using the new password previously
    const passwordHistor = user.passwordHistory;

    for (const oldHash of passwordHistor) {
      const match = await bcrypt.compare(newPassword, oldHash);

      if (match) {
        throw new BadRequestException('You cannot reuse an old password');
      }
    }

    // A user without a password has no current password to match (F57:
    // bcrypt throws on a null hash, which was a 500).
    const passwordMatched =
      !!user.password &&
      (await bcrypt.compare(currentPassword.trim(), user.password));

    if (!passwordMatched) {
      throw new BadRequestException('Invalid current password');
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

    const updated = await this.prisma.user.update({
      where: { id },
      data: {
        password: hashedPassword,
        passwordHistory: newPasswordHistory,
        passwordSet: true,
      },
    });

    // End every session of the user (all devices, and any pending 2FA
    // login); start a new one for this device.
    await endAllSessions(this.redis, id);
    const tokens = await this.startSession(updated);

    return { message: 'your password is successfully changed', tokens };
  }

  /**
   * Sends a password reset code (audit F12). The reply is the same for every
   * number, so it does not tell which numbers are registered; the SMS is not
   * awaited, so neither does the response time. Per phone number: one request
   * a minute and at most 5 an hour (429 beyond), counted whether or
   * not the number is registered.
   */
  async resetPasswordRequest(phone: string): Promise<{ message: string }> {
    // One spelling per number (09… / +2519…), so the limits cannot be dodged
    // by typing the same number another way.
    const key = normalizeEthiopianPhone(String(phone ?? ''));
    const cooldown = await this.redis.set(
      `auth:reset-password:cooldown:phone:${key}`,
      '1',
      'EX',
      RESET_REQUEST_COOLDOWN_S,
      'NX',
    );
    if (cooldown !== 'OK') {
      throw new HttpException(
        'Please wait a minute before asking for another code.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const countKey = `auth:reset-password:requests:phone:${key}`;
    const requests = await this.redis.incr(countKey);
    if (requests === 1) await this.redis.expire(countKey, 3600);
    if (requests > RESET_MAX_REQUESTS_PER_HOUR) {
      throw new HttpException(
        'Too many password reset requests. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.findResetUser(key);
    if (user) {
      const otp = generateOtp();
      // A new code replaces the previous one and gets fresh attempts.
      await this.redis.set(
        `auth:reset-password-otp:user:${user.id}`,
        otp,
        'EX',
        RESET_OTP_TTL_S,
      );
      await this.redis.del(`auth:reset-password-otp-attempts:user:${user.id}`);
      // sendSMS never throws (F09) and logs its own failures.
      void sendAndLog(
        this.prisma,
        'code',
        user.phone,
        `Your one time password is ${otp}. Use this to reset your password`,
      );
    }

    return { message: RESET_REQUEST_REPLY };
  }

  /**
   * Sets a new password with a reset code (audit F12). At most
   * 5 tries per code, each counted before it is compared, so
   * parallel guesses cannot exceed it; the code is then deleted. A code works
   * once. Unknown phone, wrong, expired or used-up code: the same 401. After a
   * reset the user's refresh token and pending login codes are revoked.
   */
  async VerifyResetPasswordRequest(
    password: string,
    phone: string,
    otp: string,
  ): Promise<{ message: string }> {
    const user = await this.findResetUser(String(phone ?? ''));
    if (!user) {
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }

    const otpKey = `auth:reset-password-otp:user:${user.id}`;
    const attemptsKey = `auth:reset-password-otp-attempts:user:${user.id}`;
    const savedOtp = await this.redis.get(otpKey);
    if (!savedOtp) {
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }

    const attempts = await this.redis.incr(attemptsKey);
    if (attempts === 1) await this.redis.expire(attemptsKey, RESET_OTP_TTL_S);
    if (attempts > RESET_MAX_ATTEMPTS_PER_CODE) {
      await this.redis.del(otpKey);
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }
    if (!sameCode(savedOtp, otp)) {
      if (attempts === RESET_MAX_ATTEMPTS_PER_CODE) {
        await this.redis.del(otpKey);
      }
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }

    // check if the user has been using the new password previously
    const passwordHistor = user.passwordHistory;

    for (const oldHash of passwordHistor) {
      const match = await bcrypt.compare(password, oldHash);

      if (match) {
        // The code stays valid, so the user can pick another password.
        await this.redis.del(attemptsKey);
        throw new BadRequestException('You cannot reuse an old password');
      }
    }

    const salt = await bcrypt.genSalt();
    const hashedPassword = await bcrypt.hash(password, salt);

    // Single use: only the request that deletes the code may use it.
    if ((await this.redis.del(otpKey)) !== 1) {
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }
    await this.redis.del(attemptsKey);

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

    // End the user's sessions on every device and pending login codes. Access
    // tokens already issued expire within 10 minutes.
    await endAllSessions(this.redis, user.id);

    return { message: 'your password is successfully changed' };
  }

  /**
   * The account a password reset is for: this number in any spelling, as at
   * login (staff numbers are stored as typed). Not a passenger without a
   * password: that row was made at booking (F26), has no account yet, and
   * signs up instead, which records the consents. Staff are told to use
   * Forgot password at sign-up, so they keep it even without a password.
   * With several, the oldest, in login's order. Request and confirm pick the
   * same user, whose id keys the code.
   */
  private findResetUser(
    phone: string,
  ): Promise<{ id: string; phone: string; passwordHistory: string[] } | null> {
    return this.prisma.user.findFirst({
      where: {
        phone: { in: phoneSpellings(phone) },
        OR: [{ password: { not: null } }, { role: { not: Role.PASSANGER } }],
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, phone: true, passwordHistory: true },
    });
  }

  /** The user with this phone number in any spelling (F26), if any. */
  private findSignUpUser(
    phone: string,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<SignUpUser | null> {
    return db.user.findFirst({
      where: { phone: { in: phoneSpellings(phone) } },
      select: {
        id: true,
        password: true,
        role: true,
        realm: true,
        enabled: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  /** Sign-up step 1 (F28): a code for a new or claimable number. */
  async registerRequest(rawPhone: string): Promise<{ message: string }> {
    const phone = normalizeEthiopianPhone(String(rawPhone ?? ''));
    const cooldown = await this.redis.set(
      `auth:register:cooldown:phone:${phone}`,
      '1',
      'EX',
      RESET_REQUEST_COOLDOWN_S,
      'NX',
    );
    if (cooldown !== 'OK') {
      throw new HttpException(
        'Please wait a minute before asking for another code.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const countKey = `auth:register:requests:phone:${phone}`;
    const requests = await this.redis.incr(countKey);
    if (requests === 1) await this.redis.expire(countKey, 3600);
    if (requests > RESET_MAX_REQUESTS_PER_HOUR) {
      throw new HttpException(
        'Too many sign-up requests. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.findSignUpUser(phone);
    if (user && !claimable(user)) {
      // sendSMS never throws (F09) and logs its own failures.
      void sendAndLog(this.prisma, 'code', phone, REGISTER_ALREADY_SMS);
    } else {
      const otp = generateOtp();
      // A new code replaces the previous one and gets fresh attempts.
      await this.redis.set(registerOtpKey(phone), otp, 'EX', RESET_OTP_TTL_S);
      await this.redis.del(registerOtpAttemptsKey(phone));
      void sendAndLog(
        this.prisma,
        'code',
        phone,
        `Your sign-up code is ${otp}. It expires in 5 minutes.`,
      );
    }

    return { message: REGISTER_REQUEST_REPLY };
  }

  /**
   * Sign-up step 2 (F28): with the right code, the passenger account is made
   * (or the passwordless passenger user of this number is taken over) and a
   * session starts. 5 tries per code, counted before the comparison; the code
   * works once.
   */
  async registerConfirm(
    input: {
      phone: string;
      otp: string;
      firstName: string;
      lastName: string;
      password: string;
      email?: string;
    },
    /** Where the user agreed to the terms; the DTO requires acceptTerms. */
    channel: ConsentChannel,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const phone = normalizeEthiopianPhone(String(input.phone ?? ''));
    const otpKey = registerOtpKey(phone);
    const attemptsKey = registerOtpAttemptsKey(phone);

    const savedOtp = await this.redis.get(otpKey);
    if (!savedOtp) {
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }
    const attempts = await this.redis.incr(attemptsKey);
    if (attempts === 1) await this.redis.expire(attemptsKey, RESET_OTP_TTL_S);
    if (attempts > RESET_MAX_ATTEMPTS_PER_CODE) {
      await this.redis.del(otpKey);
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }
    if (!sameCode(savedOtp, String(input.otp ?? ''))) {
      if (attempts === RESET_MAX_ATTEMPTS_PER_CODE) {
        await this.redis.del(otpKey);
      }
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }
    // Single use: only the request that deletes the code may use it.
    if ((await this.redis.del(otpKey)) !== 1) {
      throw new UnauthorizedException(RESET_INVALID_CODE);
    }
    await this.redis.del(attemptsKey);

    const hashedPassword = await bcrypt.hash(
      input.password,
      await bcrypt.genSalt(),
    );
    // Optional (FR01): only when given, so a claimed user keeps any email it has.
    const email = input.email?.trim().toLowerCase();
    const data = {
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      password: hashedPassword,
      passwordHistory: [hashedPassword],
      passwordSet: true,
      ...(email ? { email } : {}),
    };

    // The account and its consents are saved together, or neither is.
    const claim = (): Promise<User> =>
      this.prisma.$transaction(async (tx) => {
        const user = await this.claimSignUpUser(tx, phone, data);
        await recordSignUpConsents(tx, user.id, channel);
        return user;
      });

    let user: User;
    try {
      user = await claim();
    } catch (error) {
      // Created at the same moment (a booking, F26, or another sign-up).
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        user = await claim();
      } else {
        throw error;
      }
    }

    return this.startSession(user);
  }

  /** Creates the passenger, or takes over the passwordless passenger of this number. */
  private async claimSignUpUser(
    tx: Prisma.TransactionClient,
    phone: string,
    data: {
      firstName: string;
      lastName: string;
      password: string;
      passwordHistory: string[];
      passwordSet: boolean;
      email?: string;
    },
  ): Promise<User> {
    const existing = await this.findSignUpUser(phone, tx);
    if (!existing) {
      return tx.user.create({
        data: {
          ...data,
          phone,
          role: Role.PASSANGER,
          realm: Realm.PASSANGER,
        },
      });
    }
    if (!claimable(existing)) {
      throw new ConflictException(REGISTER_ACCOUNT_EXISTS);
    }
    // Only while it still has no password: two confirmations cannot both win.
    const taken = await tx.user.updateMany({
      where: { id: existing.id, password: null },
      data,
    });
    if (taken.count !== 1) {
      throw new ConflictException(REGISTER_ACCOUNT_EXISTS);
    }
    return tx.user.findUniqueOrThrow({ where: { id: existing.id } });
  }

  /**
   * Ends the session (device) the access token belongs to; the user's other
   * sessions stay. A token without a session (issued before sessions were
   * per device) ends the legacy single session.
   */
  async logout(id: string, sid?: string): Promise<{ message: string }> {
    await this.redis.del(
      sid ? sessionKey(id, sid) : `auth:refreshToken:user:${id}`,
    );

    return { message: 'signed out successfully.' };
  }
}
