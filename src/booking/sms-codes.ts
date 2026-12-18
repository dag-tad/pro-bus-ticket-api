import { HttpException, HttpStatus } from '@nestjs/common';
import { randomInt, timingSafeEqual } from 'crypto';
import Redis from 'ioredis';

/**
 * One-time SMS codes for booking actions (audit F29): cancelling a booking by
 * reference and collecting a refund. The same rules as the password reset
 * (F12): one request a minute and REQUESTS_PER_HOUR an hour per subject, a code
 * lives CODE_TTL_S seconds, MAX_TRIES tries counted before the comparison, and
 * a code works once.
 */
const CODE_TTL_S = 300;
const MAX_TRIES = 5;
const COOLDOWN_S = 60;
const REQUESTS_PER_HOUR = 5;

export class SmsCodes {
  constructor(
    private readonly redis: Redis,
    /** Key prefix, e.g. `booking:cancel`. */
    private readonly prefix: string,
  ) {}

  /** Throws 429 when `subject` asked too often; counts the request otherwise. */
  async allowRequest(subject: string): Promise<void> {
    const cooldown = await this.redis.set(
      `${this.prefix}:cooldown:${subject}`,
      '1',
      'EX',
      COOLDOWN_S,
      'NX',
    );
    if (cooldown !== 'OK') {
      throw new HttpException(
        'Please wait a minute before asking for another code.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const countKey = `${this.prefix}:requests:${subject}`;
    const requests = await this.redis.incr(countKey);
    if (requests === 1) await this.redis.expire(countKey, 3600);
    if (requests > REQUESTS_PER_HOUR) {
      throw new HttpException(
        'Too many code requests. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /** A new six-digit code for `subject`; replaces the previous one. */
  async issue(subject: string): Promise<string> {
    let code = '';
    for (let i = 0; i < 6; i++) code += randomInt(0, 10).toString();
    await this.redis.set(this.codeKey(subject), code, 'EX', CODE_TTL_S);
    await this.redis.del(this.triesKey(subject));
    return code;
  }

  /**
   * Whether `given` is the code for `subject`. A right code is used up; after
   * MAX_TRIES wrong tries the code is deleted.
   */
  async consume(subject: string, given: string): Promise<boolean> {
    const codeKey = this.codeKey(subject);
    const triesKey = this.triesKey(subject);
    const saved = await this.redis.get(codeKey);
    if (!saved) return false;

    const tries = await this.redis.incr(triesKey);
    if (tries === 1) await this.redis.expire(triesKey, CODE_TTL_S);
    if (tries > MAX_TRIES) {
      await this.redis.del(codeKey);
      return false;
    }

    const a = Buffer.from(saved);
    const b = Buffer.from(String(given ?? ''));
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      if (tries === MAX_TRIES) await this.redis.del(codeKey);
      return false;
    }

    // Single use: only the request that deletes the code may use it.
    if ((await this.redis.del(codeKey)) !== 1) return false;
    await this.redis.del(triesKey);
    return true;
  }

  private codeKey(subject: string) {
    return `${this.prefix}:code:${subject}`;
  }

  private triesKey(subject: string) {
    return `${this.prefix}:tries:${subject}`;
  }
}
