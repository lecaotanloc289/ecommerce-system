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
} from '@repo/core';
import type { Prisma } from '@repo/db';
import type { FastifyRequest } from 'fastify';
import type Redis from 'ioredis';
import { ulid } from 'ulid';
import type { AuthUser } from '../auth/auth.schemas';
import { TokenService } from '../auth/token.service';
import { AuditService } from '../audit/audit.service';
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
 * Failure counter per user: INCR; the window starts at the first miss and restarts at the
 * `MFA_MAX_FAILED_ATTEMPTS`-th, so a lock always lasts the full `MFA_LOCKOUT_SECONDS`.
 * KEYS: counter. ARGV: ttl, max. Returns the new count.
 */
const FAIL_LUA = `
local n = redis.call('INCR', KEYS[1])
if n == 1 or n == tonumber(ARGV[2]) then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n
`;

function failKey(userId: string): string {
  return `auth:mfa:fail:${userId}`;
}

type Factor = Prisma.MfaFactorGetPayload<object>;
type CodeKind = 'totp' | 'recovery';

/**
 * Admin second factor (decision G9): TOTP via otplib (`totp.ts`, no hand-written algorithm), encrypted
 * secrets, hashed one-time recovery codes, anti-replay (a code is accepted only for a later time
 * step than the last one, compare-and-set in the DB) and a temporary lock after
 * `MFA_MAX_FAILED_ATTEMPTS` wrong codes. A verified session is remembered on its refresh-token
 * family (`TokenService.completeMfa`), so every token the session mints carries `mfa: verified`.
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

  /** New pending secret (replaces an unconfirmed one). Vendor / platform users only. */
  async startEnrollment(user: AuthUser): Promise<MfaEnrollment> {
    const crypto = this.requireCrypto();
    const db = this.prisma.client;
    const privileged = await db.userRole.count({
      where: { userId: user.id, role: { in: PRIVILEGED_ROLES } },
    });
    if (privileged === 0) throw new DomainError('common.error.forbidden');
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

  /** Confirms the pending secret with a TOTP code: factor on, this session verified, codes issued. */
  async confirmEnrollment(
    user: AuthUser,
    code: string,
    request: FastifyRequest,
  ): Promise<MfaEnrollmentResult> {
    const crypto = this.requireCrypto();
    await this.assertNotLocked(user.id);
    await this.requireAdminSession(user);
    const factor = await this.prisma.client.mfaFactor.findUnique({ where: { userId: user.id } });
    if (!factor) throw new DomainError('auth.error.mfa-not-enrolled');
    if (factor.enabledAt) throw new DomainError('auth.error.mfa-already-enabled');

    const step = isTotpCode(code) ? await this.totpStep(factor, code, user.id, crypto) : null;
    if (step === null) return this.fail(user.id, request);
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
    if (!enabled) await this.fail(user.id, request);
    await this.clearFailures(user.id);

    const token = await this.tokens.completeMfa(user.id, user.sessionId ?? '');
    await this.audit.recordSafely({
      ...this.audit.contextFrom(request),
      action: 'mfa.enable',
      targetType: 'user',
      targetId: user.id,
    });
    return { token, recoveryCodes: codes.map(formatRecoveryCode) };
  }

  /** Second-factor challenge for this session: a TOTP code or a recovery code. */
  async verify(user: AuthUser, code: string, request: FastifyRequest) {
    const crypto = this.requireCrypto();
    await this.assertNotLocked(user.id);
    await this.requireAdminSession(user);
    const factor = await this.enabledFactor(user.id);
    const kind = await this.consume(factor, code, user.id, crypto);
    if (!kind) return this.fail(user.id, request);
    await this.clearFailures(user.id);
    const token = await this.tokens.completeMfa(user.id, user.sessionId ?? '');
    await this.audit.recordSafely({
      ...this.audit.contextFrom(request),
      action: 'mfa.verify',
      targetType: 'user',
      targetId: user.id,
      metadata: { method: kind },
    });
    return token;
  }

  /** Turns the caller's own factor off (needs a valid code); codes go with it. */
  async disable(user: AuthUser, code: string, request: FastifyRequest): Promise<void> {
    const crypto = this.requireCrypto();
    await this.assertNotLocked(user.id);
    const factor = await this.enabledFactor(user.id);
    const kind = await this.consume(factor, code, user.id, crypto);
    if (!kind) return this.fail(user.id, request);
    await this.clearFailures(user.id);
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
    await this.assertNotLocked(user.id);
    const factor = await this.enabledFactor(user.id);
    const kind = await this.consume(factor, code, user.id, crypto);
    if (!kind) return this.fail(user.id, request);
    await this.clearFailures(user.id);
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
   * again at their next sign-in. Audited by the interceptor (`user.mfa.reset`, with the reason).
   */
  async reset(actorId: string, userId: string): Promise<MfaResetResult> {
    if (actorId === userId) {
      throw new DomainError('common.error.forbidden', { reason: 'self-mfa-reset' });
    }
    await this.prisma.client.$transaction(async (tx) => {
      await assertPlatformAdmin(tx, actorId);
      const exists = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!exists) throw new DomainError('common.error.not-found', { id: userId });
      await this.removeFactor(tx, userId);
    });
    await this.clearFailures(userId);
    const revokedSessions = await this.tokens.revokeAllForUser(userId);
    return { revokedSessions };
  }

  // ------------------------------------------------------------------ internals

  private requireCrypto(): MfaCrypto {
    if (!this.crypto) throw new DomainError('auth.error.mfa-unavailable');
    return this.crypto;
  }

  /** Verification is remembered per session, so it needs the caller's live admin session. */
  private async requireAdminSession(user: AuthUser): Promise<void> {
    if (!(await this.tokens.adminSession(user.id, user.sessionId))) {
      throw new DomainError('auth.error.refresh-revoked');
    }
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

  private async assertNotLocked(userId: string): Promise<void> {
    const raw = await this.redis.get(failKey(userId));
    if (raw !== null && Number(raw) >= MFA_MAX_FAILED_ATTEMPTS) {
      const ttl = await this.redis.ttl(failKey(userId));
      throw new DomainError('auth.error.mfa-locked', {
        retryAfterSeconds: ttl > 0 ? ttl : MFA_LOCKOUT_SECONDS,
      });
    }
  }

  private async countFailure(userId: string): Promise<number> {
    const count = await this.redis.eval(
      FAIL_LUA,
      1,
      failKey(userId),
      String(MFA_LOCKOUT_SECONDS),
      String(MFA_MAX_FAILED_ATTEMPTS),
    );
    return typeof count === 'number' ? count : Number(count);
  }

  /** Counts a wrong code, audits the moment the lock starts, and throws `mfa-code-invalid`. */
  private async fail(userId: string, request: FastifyRequest): Promise<never> {
    const count = await this.countFailure(userId);
    if (count === MFA_MAX_FAILED_ATTEMPTS) {
      await this.audit.recordSafely({
        ...this.audit.contextFrom(request),
        action: 'mfa.locked',
        targetType: 'user',
        targetId: userId,
        metadata: { failedAttempts: count },
      });
    }
    throw new DomainError('auth.error.mfa-code-invalid');
  }

  private async clearFailures(userId: string): Promise<void> {
    await this.redis.del(failKey(userId));
  }
}
