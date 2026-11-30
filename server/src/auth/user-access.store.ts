import { Inject, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { REDIS } from '../redis/redis.module';

/** Account states that make every live access token of the user unusable (decision G7). */
export type BlockedAccountState = 'BANNED' | 'DELETED';

/** Covers clock skew between API instances on top of the access-token lifetime. */
const SKEW_SECONDS = 60;

/**
 * Cheap per-user denylist for live access tokens, checked by `JwtAuthGuard` on every request
 * (one Redis GET, no DB query): `auth:user-blocked:<userId>` = `BANNED` | `DELETED`.
 *
 * The flag only has to outlive the access tokens already handed out — refresh and OAuth login
 * re-read `User.status` from the DB, so a blocked user cannot mint new ones — hence its TTL is the
 * access-token lifetime (`JWT_ACCESS_TTL`) plus a skew margin. Unban deletes it.
 *
 * Reads **fail open** (logged): a Redis outage must not take every signed-in request down, and
 * refresh already fails while Redis is unreachable, so the exposure is bounded by `JWT_ACCESS_TTL`.
 */
@Injectable()
export class UserAccessStore {
  private readonly logger = new Logger(UserAccessStore.name);

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async block(userId: string, state: BlockedAccountState): Promise<void> {
    await this.redis.set(key(userId), state, 'EX', this.env.JWT_ACCESS_TTL + SKEW_SECONDS);
  }

  async unblock(userId: string): Promise<void> {
    await this.redis.del(key(userId));
  }

  /** The blocked state of `userId`, or null (also when Redis cannot be read — fail open). */
  async blockedState(userId: string): Promise<BlockedAccountState | null> {
    let value: string | null;
    try {
      value = await this.redis.get(key(userId));
    } catch (error) {
      this.logger.warn({ err: error, userId }, 'user access flag unreadable, allowing request');
      return null;
    }
    return value === 'BANNED' || value === 'DELETED' ? value : null;
  }
}

function key(userId: string): string {
  return `auth:user-blocked:${userId}`;
}
