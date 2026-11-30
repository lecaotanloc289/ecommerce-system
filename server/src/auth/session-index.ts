import type Redis from 'ioredis';
import { type AuthApp, AuthAppSchema } from './auth.schemas';

/**
 * Login sessions in Redis (no DB table). A session = one refresh-token family:
 *
 *   auth:rt:family:<fid>  hash { userId, current, prev?, rotatedAt?, app?, createdAt?, lastUsedAt?,
 *                                ip?, ua?, mfa? }                EX <refresh ttl, sliding>
 *   (`mfa` = id of the TOTP factor the session passed — a re-enrolled factor has a new id, so an
 *   old session never counts as verified for it)
 *   auth:rt:user:<userId> set of the user's family ids          EX <refresh ttl, sliding>
 *
 * The per-user set is the session index (`GET /v1/me/sessions`, `revokeAllForUser`). It may hold
 * ids of families that already expired; readers prune them. Families created before the index
 * existed join it at their next rotation.
 */
export function familyKey(familyId: string): string {
  return `auth:rt:family:${familyId}`;
}

export function userSessionsKey(userId: string): string {
  return `auth:rt:user:${userId}`;
}

/** One live session as stored. Times are epoch ms; null on families older than the field. */
export interface SessionRecord {
  familyId: string;
  userId: string;
  app: AuthApp | null;
  createdAt: number | null;
  lastUsedAt: number | null;
  ip: string | null;
  userAgent: string | null;
  /** Id of the TOTP factor this session passed (G9); verified only while that factor is the user's. */
  mfaFactorId: string | null;
}

/** Request facts recorded on a session (shown to the user in the session list). */
export interface SessionMeta {
  ip?: string | null;
  userAgent?: string | null;
}

/** Longest user agent stored (a header can be kilobytes). */
export const SESSION_USER_AGENT_MAX = 300;

export function truncateUserAgent(value: string | undefined | null): string | null {
  if (!value) return null;
  return value.length > SESSION_USER_AGENT_MAX ? value.slice(0, SESSION_USER_AGENT_MAX) : value;
}

function toNumber(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** A family hash → record; null when the hash is gone (`HGETALL` of a missing key is `{}`). */
export function parseSessionRecord(
  familyId: string,
  hash: Record<string, string>,
): SessionRecord | null {
  const userId = hash.userId;
  if (!userId || !hash.current) return null;
  const app = AuthAppSchema.safeParse(hash.app);
  return {
    familyId,
    userId,
    app: app.success ? app.data : null,
    createdAt: toNumber(hash.createdAt),
    lastUsedAt: toNumber(hash.lastUsedAt ?? hash.rotatedAt),
    ip: hash.ip || null,
    userAgent: hash.ua || null,
    mfaFactorId: hash.mfa || null,
  };
}

/**
 * The user's live sessions, most recently used first. Ids whose family is gone (expired, revoked)
 * or belongs to someone else are removed from the index on the way.
 */
export async function listUserSessions(redis: Redis, userId: string): Promise<SessionRecord[]> {
  const indexKey = userSessionsKey(userId);
  const familyIds = await redis.smembers(indexKey);
  if (familyIds.length === 0) return [];
  const pipeline = redis.pipeline();
  for (const familyId of familyIds) pipeline.hgetall(familyKey(familyId));
  const results = (await pipeline.exec()) ?? [];
  const sessions: SessionRecord[] = [];
  const stale: string[] = [];
  familyIds.forEach((familyId, index) => {
    const [error, hash] = results[index] ?? [null, {}];
    if (error) throw error;
    const record = isStringRecord(hash) ? parseSessionRecord(familyId, hash) : null;
    if (record && record.userId === userId) sessions.push(record);
    else stale.push(familyId);
  });
  if (stale.length > 0) await redis.srem(indexKey, ...stale);
  return sessions.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).every((item) => typeof item === 'string')
  );
}

/**
 * Signs the user out everywhere: deletes every refresh-token family in their session index (each
 * one's next refresh fails with `auth.error.refresh-revoked`) except `keepFamilyId`, and returns
 * how many were revoked. Access tokens already issued stay valid until they expire (≤ 15 min).
 *
 * The integration point for account bans (T11.4) and admin MFA resets. Families created before
 * the session index existed and never refreshed since are not in the index and survive.
 */
export async function revokeAllForUser(
  redis: Redis,
  userId: string,
  options: { keepFamilyId?: string } = {},
): Promise<number> {
  const sessions = await listUserSessions(redis, userId);
  const doomed = sessions.filter((s) => s.familyId !== options.keepFamilyId);
  if (doomed.length === 0) return 0;
  const multi = redis.multi();
  for (const session of doomed) multi.del(familyKey(session.familyId));
  multi.srem(userSessionsKey(userId), ...doomed.map((s) => s.familyId));
  await multi.exec();
  return doomed.length;
}
