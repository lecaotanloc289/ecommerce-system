import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  DomainError,
  isRecoveryCode,
  isTotpCode,
  MFA_LOCKOUT_SECONDS,
  MFA_MAX_FAILED_ATTEMPTS,
  MFA_TOTP_ISSUER,
  type MfaEnrollment,
  type MfaEnrollmentResult,
  type MfaRecoveryCodes,
  type MfaResetResult,
  type MfaStatus,
  normalizeRecoveryCode,
  type Role,
  type TokenResponse,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import type { FastifyRequest } from 'fastify';
import type Redis from 'ioredis';
import { ulid } from 'ulid';
import type { AuthUser } from '../auth/auth.schemas';
import { TokenService } from '../auth/token.service';
import { type AuditEntry, AuditService, insertAuditLog } from '../audit/audit.service';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { assertPlatformAdmin } from '../platform/platform-admin-guard';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS } from '../redis/redis.module';
import { isUniqueViolation } from '../vendor/vendor-scope';
import { formatRecoveryCode, generateRecoveryCodes, MfaCrypto } from './mfa-crypto';
import { newTotpSecret, totpUri, verifyTotp } from './totp';

const PRIVILEGED_ROLES: Role[] = [
  'VENDOR_OWNER',
  'VENDOR_STAFF',
  'PLATFORM_STAFF',
  'PLATFORM_ADMIN',
];
const PLATFORM_ROLES: Role[] = ['PLATFORM_STAFF', 'PLATFORM_ADMIN'];

/**
 * Ceiling of code attempts per USER (all sessions together) within `MFA_LOCKOUT_SECONDS`; each
 * session has its own, lower `MFA_MAX_FAILED_ATTEMPTS`. Twice the session limit: one session (a
 * stolen refresh cookie) can never lock the real admin out, while brute force over many fresh
 * sessions stays bounded.
 */
export const MFA_MAX_ATTEMPTS_PER_USER = 2 * MFA_MAX_FAILED_ATTEMPTS;

/**
 * Claims one code attempt, atomically, BEFORE the code is checked — so parallel guesses cannot
 * all slip past a read-then-increment check — on two counters: the session's and (unless the
 * session already passed the factor) the user's. Each window starts at its first attempt and
 * restarts at its `max`-th, so a lock lasts the full `ttl` after it; attempts beyond `max` do not
 * extend it. A successful attempt deletes both keys.
 * KEYS: session counter, user counter. ARGV: ttl, session max, user max, count user (1 | 0).
 * Returns { session attempt, session ttl, user attempt (0 = not counted), user ttl }.
 */
const CLAIM_ATTEMPT_LUA = `
local function claim(key, max)
  local n = redis.call('INCR', key)
  if n == 1 or n == max then redis.call('EXPIRE', key, ARGV[1]) end
  return n
end
local s = claim(KEYS[1], tonumber(ARGV[2]))
local u = 0
if ARGV[4] == '1' then u = claim(KEYS[2], tonumber(ARGV[3])) end
return { s, redis.call('TTL', KEYS[1]), u, redis.call('TTL', KEYS[2]) }
`;

/** Per-user attempt counter (all sessions). */
export function mfaUserAttemptsKey(userId: string): string {
  return `auth:mfa:fail:${userId}`;
}

/** Per-session attempt counter. */
export function mfaSessionAttemptsKey(userId: string, sessionId: string): string {
  return `auth:mfa:fail:${userId}:${sessionId}`;
}

/** One claimed attempt: which counter, if any, reached its limit with it. */
interface Attempt {
  sessionId: string;
  session: number;
  user: number;
}

type Factor = Prisma.MfaFactorGetPayload<object>;
type CodeKind = 'totp' | 'recovery';

/**
 * Admin second factor (decision G9): TOTP via otplib (`totp.ts`, no hand-written algorithm),
 * encrypted secrets, hashed one-time recovery codes, anti-replay (a code is accepted only for a
 * later time step than the last one, compare-and-set in the DB) and a temporary lock after
 * `MFA_MAX_FAILED_ATTEMPTS` attempts without success. A passed factor is remembered on the
 * session's refresh-token family as the factor's id (`TokenService.markSessionMfa`), so every token
 * the session mints carries `mfa: verified` — for that factor only (a re-enrolled factor has a new
 * id). Every code-taking call needs the caller's admin session.
 */
@Injectable()
export class MfaService {
  private readonly logger = new Logger(MfaService.name);
  private readonly crypto: MfaCrypto | null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(ENV) private readonly env: Env,
  ) {
    this.crypto = env.MFA_ENCRYPTION_KEY ? new MfaCrypto(env.MFA_ENCRYPTION_KEY) : null;
    if (!this.crypto) this.logger.warn('MFA_ENCRYPTION_KEY unset: admin 2FA enrolment is disabled');
  }

  async status(user: AuthUser): Promise<MfaStatus> {
    const db = this.prisma.client;
    const [factor, platformRoles, remaining] = await Promise.all([
      db.mfaFactor.findUnique({ where: { userId: user.id }, select: { enabledAt: true } }),
      db.userRole.count({
        where: { userId: user.id, vendorId: null, role: { in: PLATFORM_ROLES } },
      }),
      db.mfaRecoveryCode.count({ where: { userId: user.id, usedAt: null } }),
    ]);
    const enabled = (factor?.enabledAt ?? null) !== null;
    return {
      enabled,
      verified: enabled && user.mfa === 'verified',
      required: enabled || (this.env.ADMIN_MFA_REQUIRED && platformRoles > 0),
      recoveryCodesRemaining: enabled ? remaining : 0,
    };
  }

  /** New pending secret (replaces an unconfirmed one). Vendor / platform users, admin sessions. */
  async startEnrollment(user: AuthUser): Promise<MfaEnrollment> {
    const crypto = this.requireCrypto();
    const db = this.prisma.client;
    const privileged = await db.userRole.count({
      where: { userId: user.id, role: { in: PRIVILEGED_ROLES } },
    });
    if (privileged === 0) throw new DomainError('common.error.forbidden');
    await this.requireAdminSession(user);
    const existing = await db.mfaFactor.findUnique({ where: { userId: user.id } });
    if (existing?.enabledAt) throw new DomainError('auth.error.mfa-already-enabled');

    const secret = newTotpSecret();
    const secretEncrypted = crypto.encryptSecret(secret, user.id);
    // Replace a pending secret only (`enabledAt: null`): a concurrent confirmation is never undone.
    const replaced = await db.mfaFactor.updateMany({
      where: { userId: user.id, enabledAt: null },
      data: { secretEncrypted, lastUsedStep: null },
    });
    if (replaced.count === 0) {
      try {
        await db.mfaFactor.create({ data: { id: ulid(), userId: user.id, secretEncrypted } });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // Another request created (and maybe confirmed) the factor in between.
        throw new DomainError('common.error.conflict', { reason: 'mfa-enrollment-in-progress' });
      }
    }
    const account = await db.user.findUnique({
      where: { id: user.id },
      select: { email: true, name: true },
    });
    return {
      secret,
      otpauthUri: totpUri(secret, MFA_TOTP_ISSUER, account?.email ?? account?.name ?? user.id),
    };
  }

  /**
   * Confirms the pending secret with a TOTP code: this session is marked first (so a session lost
   * meanwhile fails BEFORE anything is enabled), then the factor is enabled and the recovery codes
   * stored in one transaction; the response always carries the codes once the factor is on.
   */
  async confirmEnrollment(
    user: AuthUser,
    code: string,
    request: FastifyRequest,
  ): Promise<MfaEnrollmentResult> {
    const crypto = this.requireCrypto();
    const sessionId = await this.requireAdminSession(user);
    const factor = await this.prisma.client.mfaFactor.findUnique({ where: { userId: user.id } });
    if (!factor) throw new DomainError('auth.error.mfa-not-enrolled');
    if (factor.enabledAt) throw new DomainError('auth.error.mfa-already-enabled');
    const attempt = await this.claimAttempt(user, sessionId);

    const step = isTotpCode(code) ? await this.totpStep(factor, code, user.id, crypto) : null;
    if (step === null) return this.fail(user.id, attempt, request);
    await this.tokens.markSessionMfa(user.id, sessionId, factor.id);
    const codes = generateRecoveryCodes();
    const enabled = await this.prisma.client.$transaction(async (tx) => {
      const updated = await tx.mfaFactor.updateMany({
        where: { id: factor.id, enabledAt: null, ...this.stepGuard(step) },
        data: { enabledAt: new Date(), lastUsedStep: step },
      });
      if (updated.count !== 1) return false;
      await this.replaceRecoveryCodes(tx, user.id, codes, crypto);
      return true;
    });
    if (!enabled) {
      // Lost a race (same code used elsewhere, or a concurrent confirmation): undo the mark.
      await this.tokens.forgetSessionMfa(sessionId, factor.id);
      return this.fail(user.id, attempt, request);
    }
    await this.clearAttempts(user.id, sessionId);
    await this.audit.recordSafely({
      ...this.audit.contextFrom(request),
      action: 'mfa.enable',
      targetType: 'user',
      targetId: user.id,
    });
    const token = await this.tokens.verifiedSessionToken(user.id, sessionId, factor.id);
    return { token, recoveryCodes: codes.map(formatRecoveryCode) };
  }

  /** Second-factor challenge for this session: a TOTP code or a recovery code. */
  async verify(user: AuthUser, code: string, request: FastifyRequest): Promise<TokenResponse> {
    const crypto = this.requireCrypto();
    const sessionId = await this.requireAdminSession(user);
    const factor = await this.enabledFactor(user.id);
    const attempt = await this.claimAttempt(user, sessionId);
    const kind = await this.consume(factor, code, user.id, crypto);
    if (!kind) return this.fail(user.id, attempt, request);
    await this.clearAttempts(user.id, sessionId);
    await this.tokens.markSessionMfa(user.id, sessionId, factor.id);
    await this.audit.recordSafely({
      ...this.audit.contextFrom(request),
      action: 'mfa.verify',
      targetType: 'user',
      targetId: user.id,
      metadata: { method: kind },
    });
    return this.tokens.verifiedSessionToken(user.id, sessionId, factor.id);
  }

  /** Turns the caller's own factor off (needs a valid code); codes go with it. */
  async disable(user: AuthUser, code: string, request: FastifyRequest): Promise<void> {
    const crypto = this.requireCrypto();
    const sessionId = await this.requireAdminSession(user);
    const factor = await this.enabledFactor(user.id);
    const attempt = await this.claimAttempt(user, sessionId);
    const kind = await this.consume(factor, code, user.id, crypto);
    if (!kind) return this.fail(user.id, attempt, request);
    await this.clearAttempts(user.id, sessionId);
    await this.removeFactor(this.prisma.client, user.id);
    await this.audit.recordSafely({
      ...this.audit.contextFrom(request),
      action: 'mfa.disable',
      targetType: 'user',
      targetId: user.id,
      metadata: { method: kind },
    });
  }

  /** New recovery codes (the old set stops working); needs a valid code. */
  async regenerateRecoveryCodes(
    user: AuthUser,
    code: string,
    request: FastifyRequest,
  ): Promise<MfaRecoveryCodes> {
    const crypto = this.requireCrypto();
    const sessionId = await this.requireAdminSession(user);
    const factor = await this.enabledFactor(user.id);
    const attempt = await this.claimAttempt(user, sessionId);
    const kind = await this.consume(factor, code, user.id, crypto);
    if (!kind) return this.fail(user.id, attempt, request);
    await this.clearAttempts(user.id, sessionId);
    const codes = generateRecoveryCodes();
    await this.prisma.client.$transaction((tx) =>
      this.replaceRecoveryCodes(tx, user.id, codes, crypto),
    );
    await this.audit.recordSafely({
      ...this.audit.contextFrom(request),
      action: 'mfa.recovery-codes.regenerate',
      targetType: 'user',
      targetId: user.id,
    });
    return { recoveryCodes: codes.map(formatRecoveryCode) };
  }

  /**
   * Another admin removes a user's factor (lost device) and signs them out everywhere; they enrol
   * again at their next sign-in. Audited (`user.mfa.reset`, with the reason) inside the same
   * transaction as the factor removal (`audit` = the request's `@PendingAudit()` entry).
   */
  async reset(actorId: string, userId: string, audit: AuditEntry): Promise<MfaResetResult> {
    if (actorId === userId) {
      throw new DomainError('common.error.forbidden', { reason: 'self-mfa-reset' });
    }
    await this.prisma.client.$transaction(async (tx) => {
      await assertPlatformAdmin(tx, actorId);
      const exists = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!exists) throw new DomainError('common.error.not-found', { id: userId });
      await this.removeFactor(tx, userId);
      await insertAuditLog(tx, audit);
    });
    // Session counters die with the sessions revoked below (and expire on their own).
    await this.redis.del(mfaUserAttemptsKey(userId));
    const revokedSessions = await this.tokens.revokeAllForUser(userId);
    return { revokedSessions };
  }

  // ------------------------------------------------------------------ internals

  private requireCrypto(): MfaCrypto {
    if (!this.crypto) throw new DomainError('auth.error.mfa-unavailable');
    return this.crypto;
  }

  /**
   * The caller's live admin session id. A token without `sid` (minted before the claim existed)
   * → 401 `auth.error.token-invalid`: the SDK refreshes (the new token has it) and retries. A gone,
   * foreign or storefront session → 401 `auth.error.refresh-revoked` (sign in again).
   */
  private async requireAdminSession(user: AuthUser): Promise<string> {
    if (user.sessionId === undefined) throw new DomainError('auth.error.token-invalid');
    if (!(await this.tokens.adminSession(user.id, user.sessionId))) {
      throw new DomainError('auth.error.refresh-revoked');
    }
    return user.sessionId;
  }

  private async enabledFactor(userId: string): Promise<Factor> {
    const factor = await this.prisma.client.mfaFactor.findUnique({ where: { userId } });
    if (!factor?.enabledAt) throw new DomainError('auth.error.mfa-not-enrolled');
    return factor;
  }

  private stepGuard(step: number): Prisma.MfaFactorWhereInput {
    return { OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: step } }] };
  }

  /** Time step of a valid TOTP code newer than the last accepted one; null otherwise. */
  private async totpStep(
    factor: Factor,
    code: string,
    userId: string,
    crypto: MfaCrypto,
  ): Promise<number | null> {
    const secret = crypto.decryptSecret(factor.secretEncrypted, userId);
    return verifyTotp(secret, code.trim(), factor.lastUsedStep);
  }

  /**
   * Checks and burns a code of an enabled factor: a TOTP code moves `lastUsedStep` forward
   * (compare-and-set — the same code twice, even concurrently, passes once); a recovery code is
   * marked used (compare-and-set on `used_at`). Null = wrong or already used.
   */
  private async consume(
    factor: Factor,
    code: string,
    userId: string,
    crypto: MfaCrypto,
  ): Promise<CodeKind | null> {
    const db = this.prisma.client;
    if (isTotpCode(code)) {
      const step = await this.totpStep(factor, code, userId, crypto);
      if (step === null) return null;
      const updated = await db.mfaFactor.updateMany({
        where: { id: factor.id, ...this.stepGuard(step) },
        data: { lastUsedStep: step },
      });
      return updated.count === 1 ? 'totp' : null;
    }
    if (isRecoveryCode(code)) {
      const codeHash = crypto.hashRecoveryCode(userId, normalizeRecoveryCode(code));
      const used = await db.mfaRecoveryCode.updateMany({
        where: { userId, codeHash, usedAt: null },
        data: { usedAt: new Date() },
      });
      return used.count === 1 ? 'recovery' : null;
    }
    return null;
  }

  private async replaceRecoveryCodes(
    tx: Prisma.TransactionClient,
    userId: string,
    codes: readonly string[],
    crypto: MfaCrypto,
  ): Promise<void> {
    await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
    await tx.mfaRecoveryCode.createMany({
      data: codes.map((code) => ({
        id: ulid(),
        userId,
        codeHash: crypto.hashRecoveryCode(userId, code),
      })),
    });
  }

  private async removeFactor(db: Prisma.TransactionClient, userId: string): Promise<void> {
    await db.mfaRecoveryCode.deleteMany({ where: { userId } });
    await db.mfaFactor.deleteMany({ where: { userId } });
  }

  /**
   * Claims one attempt (atomic INCR before the check) on the session's counter and — unless the
   * session already passed the factor (`mfa: verified`, e.g. disable / new recovery codes) — the
   * user's. Past `MFA_MAX_FAILED_ATTEMPTS` for the session or `MFA_MAX_ATTEMPTS_PER_USER` for the
   * user → 429 `auth.error.mfa-locked {retryAfterSeconds}`, even for a right code. So a session
   * holding only the first factor locks itself, never the real admin's other sessions.
   */
  private async claimAttempt(user: AuthUser, sessionId: string): Promise<Attempt> {
    const result = await this.redis.eval(
      CLAIM_ATTEMPT_LUA,
      2,
      mfaSessionAttemptsKey(user.id, sessionId),
      mfaUserAttemptsKey(user.id),
      String(MFA_LOCKOUT_SECONDS),
      String(MFA_MAX_FAILED_ATTEMPTS),
      String(MFA_MAX_ATTEMPTS_PER_USER),
      user.mfa === 'verified' ? '0' : '1',
    );
    const [session, sessionTtl, userCount, userTtl] = Array.isArray(result)
      ? result.map(Number)
      : [];
    if (session === undefined || Number.isNaN(session) || userCount === undefined) {
      throw new DomainError('common.error.internal', { reason: 'mfa-attempt-counter' });
    }
    const lockedTtl =
      session > MFA_MAX_FAILED_ATTEMPTS
        ? sessionTtl
        : userCount > MFA_MAX_ATTEMPTS_PER_USER
          ? userTtl
          : null;
    if (lockedTtl !== null) {
      throw new DomainError('auth.error.mfa-locked', {
        retryAfterSeconds:
          lockedTtl !== undefined && lockedTtl > 0 ? lockedTtl : MFA_LOCKOUT_SECONDS,
      });
    }
    return { sessionId, session, user: userCount };
  }

  /**
   * A wrong code: audits (and logs, as an ops alert) the attempt that starts a lock — of this
   * session, or of the whole user — then 422 `mfa-code-invalid`.
   */
  private async fail(userId: string, attempt: Attempt, request: FastifyRequest): Promise<never> {
    const scope =
      attempt.user === MFA_MAX_ATTEMPTS_PER_USER
        ? 'user'
        : attempt.session === MFA_MAX_FAILED_ATTEMPTS
          ? 'session'
          : null;
    if (scope) {
      const failedAttempts = scope === 'user' ? attempt.user : attempt.session;
      this.logger.warn({ userId, sessionId: attempt.sessionId, scope }, '2FA locked');
      await this.audit.recordSafely({
        ...this.audit.contextFrom(request),
        action: 'mfa.locked',
        targetType: 'user',
        targetId: userId,
        metadata: { scope, failedAttempts, sessionId: attempt.sessionId },
      });
    }
    throw new DomainError('auth.error.mfa-code-invalid');
  }

  /** After a success: this session's counter and the user's. */
  private async clearAttempts(userId: string, sessionId: string): Promise<void> {
    await this.redis.del(mfaSessionAttemptsKey(userId, sessionId), mfaUserAttemptsKey(userId));
  }
}
