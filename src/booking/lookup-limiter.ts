import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from 'src/redis/redis.provider';
import { normalizeEthiopianPhone } from 'src/common/ethiopian-phone';

/**
 * Failed public booking lookups (audit F27, user decision): LOOKUP_MAX_FAILURES
 * failed lookups for one phone number, or for one ticket number or booking
 * reference, within LOOKUP_FAILURE_WINDOW_S lock lookups for it for
 * LOOKUP_LOCK_S (429). Successful lookups are not counted. Per-IP limits are
 * left to E1.
 */
export const LOOKUP_MAX_FAILURES = 10;
export const LOOKUP_FAILURE_WINDOW_S = 900;
export const LOOKUP_LOCK_S = 900;
export const LOOKUP_LOCKED = 'Too many failed lookups. Please try again later.';

const failuresKey = (subject: string) => `booking:lookup-failures:${subject}`;
const lockKey = (subject: string) => `booking:lookup-lock:${subject}`;

@Injectable()
export class BookingLookupLimiter {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * Runs `lookup` unless the phone or the key is locked. A null result is a
   * failure and is counted against both; the failure that reaches the limit
   * locks and is answered with 429.
   */
  async attempt<T>(
    phone: string,
    key: string,
    lookup: () => Promise<T | null>,
  ): Promise<T | null> {
    const subjects = [
      `phone:${normalizeEthiopianPhone(phone)}`,
      `key:${key.trim().toUpperCase()}`,
    ];

    for (const subject of subjects) {
      if (await this.redis.get(lockKey(subject))) {
        throw new HttpException(LOOKUP_LOCKED, HttpStatus.TOO_MANY_REQUESTS);
      }
    }

    const result = await lookup();
    if (result !== null) return result;

    let locked = false;
    for (const subject of subjects) {
      const failures = await this.redis.incr(failuresKey(subject));
      if (failures === 1) {
        await this.redis.expire(failuresKey(subject), LOOKUP_FAILURE_WINDOW_S);
      }
      if (failures >= LOOKUP_MAX_FAILURES) {
        await this.redis.set(lockKey(subject), '1', 'EX', LOOKUP_LOCK_S);
        await this.redis.del(failuresKey(subject));
        locked = true;
      }
    }
    if (locked) {
      throw new HttpException(LOOKUP_LOCKED, HttpStatus.TOO_MANY_REQUESTS);
    }
    return null;
  }
}
