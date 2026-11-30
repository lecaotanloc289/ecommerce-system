import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS } from '../redis/redis.module';
import type { AuthApp } from './auth.schemas';
import {
  familyKey,
  listUserSessions,
  parseSessionRecord,
  revokeAllForUser,
  type SessionMeta,
  type SessionRecord,
  truncateUserAgent,
  userSessionsKey,
} from './session-index';

export type RotateResult = 'rotated' | 'grace' | 'reused' | 'missing';

/**
 * How long the token that was just rotated away may still be presented without counting as reuse.
 * Covers benign races: two tabs / SSR + client / StrictMode refreshing with the same cookie.
 */
export const REFRESH_REUSE_GRACE_MS = 10_000;

/**
 * Atomic compare-and-swap of the family's current token hash.
 *   1 → presented == current: rotate to the new hash (remember the old one as `prev`), record the
 *       activity (lastUsedAt, ip, ua), refresh the TTL and (re-)index the family under its user
 *   2 → presented == prev, rotated ≤ grace ago: benign concurrent retry — nothing changes
 *  -1 → anything else in a live family (replay of an old token): delete the family (reuse detection)
 *   0 → family unknown (expired, logged out, or already revoked)
 * KEYS: family, user session index
 * ARGV: presented, next, ttlSeconds, nowMs ('' → Redis server clock), graceMs, familyId, ip, ua
 * Time comes from Redis `TIME` so API instances with skewed clocks agree on the window;
 * `nowMs` exists only as a test seam.
 */
const ROTATE_LUA = `
local now = tonumber(ARGV[4])
if not now then
  local t = redis.call('TIME')
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end
local current = redis.call('HGET', KEYS[1], 'current')
if not current then return 0 end
if current == ARGV[1] then
  redis.call('HSET', KEYS[1], 'current', ARGV[2], 'prev', ARGV[1], 'rotatedAt', now, 'lastUsedAt', now)
  if ARGV[7] ~= '' then redis.call('HSET', KEYS[1], 'ip', ARGV[7]) end
  if ARGV[8] ~= '' then redis.call('HSET', KEYS[1], 'ua', ARGV[8]) end
  redis.call('EXPIRE', KEYS[1], ARGV[3])
  redis.call('SADD', KEYS[2], ARGV[6])
  redis.call('EXPIRE', KEYS[2], ARGV[3])
  return 1
end
local prev = redis.call('HGET', KEYS[1], 'prev')
local rotatedAt = tonumber(redis.call('HGET', KEYS[1], 'rotatedAt'))
if prev == ARGV[1] and rotatedAt and (now - rotatedAt) <= tonumber(ARGV[5]) then
  return 2
end
redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[6])
return -1
`;

/**
 * Records that a family passed the second factor `factorId` — only if it still exists, belongs to
 * the user and is an admin session (HSET on a deleted key would resurrect it without a TTL).
 * KEYS: family. ARGV: userId, factorId.
 */
const MARK_MFA_LUA = `
if redis.call('HGET', KEYS[1], 'userId') ~= ARGV[1] then return 0 end
if redis.call('HGET', KEYS[1], 'app') ~= 'admin' then return 0 end
redis.call('HSET', KEYS[1], 'mfa', ARGV[2])
return 1
`;

/** Forgets the factor a family passed (only `factorId`). KEYS: family. ARGV: factorId. */
const CLEAR_MFA_LUA = `
if redis.call('HGET', KEYS[1], 'mfa') == ARGV[1] then redis.call('HDEL', KEYS[1], 'mfa') end
return 1
`;

/** Deletes one family if it belongs to the user. KEYS: family, user index. ARGV: userId, familyId. */
const REVOKE_OWNED_LUA = `
if redis.call('HGET', KEYS[1], 'userId') ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[2])
return 1
`;

export interface RotateOptions extends SessionMeta {
  /** Test seam only — production uses the Redis server clock. */
  nowMs?: number;
}

/**
 * Refresh-token state + the per-user session index in Redis (no DB table; layout in
 * `session-index.ts`). `current` / `prev` are sha256 hashes — raw tokens are never stored.
 */
@Injectable()
export class RefreshTokenStore {
  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  async createFamily(
    familyId: string,
    userId: string,
    tokenHash: string,
    ttlSeconds: number,
    session: SessionMeta & { app: AuthApp },
  ): Promise<void> {
    const key = familyKey(familyId);
    const indexKey = userSessionsKey(userId);
    const now = Date.now();
    const userAgent = truncateUserAgent(session.userAgent);
    await this.redis
      .multi()
      .hset(key, {
        userId,
        current: tokenHash,
        app: session.app,
        createdAt: now,
        lastUsedAt: now,
        ...(session.ip ? { ip: session.ip } : {}),
        ...(userAgent ? { ua: userAgent } : {}),
      })
      .expire(key, ttlSeconds)
      .sadd(indexKey, familyId)
      .expire(indexKey, ttlSeconds)
      .exec();
  }

  async rotate(
    familyId: string,
    userId: string,
    presentedHash: string,
    nextHash: string,
    ttlSeconds: number,
    options: RotateOptions = {},
  ): Promise<RotateResult> {
    const result = await this.redis.eval(
      ROTATE_LUA,
      2,
      familyKey(familyId),
      userSessionsKey(userId),
      presentedHash,
      nextHash,
      String(ttlSeconds),
      options.nowMs === undefined ? '' : String(options.nowMs),
      String(REFRESH_REUSE_GRACE_MS),
      familyId,
      options.ip ?? '',
      truncateUserAgent(options.userAgent) ?? '',
    );
    if (result === 1) return 'rotated';
    if (result === 2) return 'grace';
    if (result === -1) return 'reused';
    return 'missing';
  }

  async revokeFamily(familyId: string, userId: string): Promise<void> {
    await this.redis
      .multi()
      .del(familyKey(familyId))
      .srem(userSessionsKey(userId), familyId)
      .exec();
  }

  /** The live family, or null (expired / revoked / never existed). */
  async getFamily(familyId: string): Promise<SessionRecord | null> {
    return parseSessionRecord(familyId, await this.redis.hgetall(familyKey(familyId)));
  }

  /**
   * Records that the family passed TOTP factor `factorId`; false if it is gone, not the user's or
   * not an admin session.
   */
  async markMfaVerified(familyId: string, userId: string, factorId: string): Promise<boolean> {
    return (await this.redis.eval(MARK_MFA_LUA, 1, familyKey(familyId), userId, factorId)) === 1;
  }

  /** Undoes `markMfaVerified` (only if the family still records `factorId`). */
  async clearMfaVerified(familyId: string, factorId: string): Promise<void> {
    await this.redis.eval(CLEAR_MFA_LUA, 1, familyKey(familyId), factorId);
  }

  listSessions(userId: string): Promise<SessionRecord[]> {
    return listUserSessions(this.redis, userId);
  }

  /** Revokes one of the user's sessions; false if it is gone or belongs to someone else. */
  async revokeSession(userId: string, familyId: string): Promise<boolean> {
    const result = await this.redis.eval(
      REVOKE_OWNED_LUA,
      2,
      familyKey(familyId),
      userSessionsKey(userId),
      userId,
      familyId,
    );
    return result === 1;
  }

  revokeAllForUser(userId: string, keepFamilyId?: string): Promise<number> {
    return revokeAllForUser(this.redis, userId, keepFamilyId ? { keepFamilyId } : {});
  }
}
