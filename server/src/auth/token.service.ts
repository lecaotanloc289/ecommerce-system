import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { JwtService, TokenExpiredError } from '@nestjs/jwt';
import {
  DomainError,
  Role,
  type TokenResponse,
  TokenResponseSchema,
  type UserStatus,
  VendorStatus,
} from '@repo/core';
import { ulid } from 'ulid';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import {
  AccessTokenClaimsSchema,
  type AccessTokenClaims,
  type AuthApp,
  type AccessTokenClaimsInput,
  type MfaClaim,
  RefreshTokenClaimsSchema,
  type RefreshTokenClaims,
  type RefreshTokenClaimsInput,
} from './auth.schemas';
import { RefreshTokenStore } from './refresh-token.store';
import type { SessionMeta, SessionRecord } from './session-index';

const ALGORITHM = 'HS256';

export interface RoleRow {
  role: Role;
  vendorId: string | null;
  vendor: { status: VendorStatus } | null;
}

const VENDOR_ROLES: ReadonlySet<Role> = new Set([Role.VENDOR_OWNER, Role.VENDOR_STAFF]);

/**
 * Access-token claims from UserRole rows. Vendor roles count only while their vendor is
 * ACTIVE (a PENDING/SUSPENDED vendor grants nothing); `vendorId` is the oldest such role's
 * vendor (rows must be ordered by createdAt asc).
 */
export function buildClaims(userId: string, rows: readonly RoleRow[]): AccessTokenClaimsInput {
  const roles = new Set<Role>();
  let vendorId: string | undefined;
  for (const row of rows) {
    if (VENDOR_ROLES.has(row.role)) {
      if (row.vendorId === null || row.vendor?.status !== VendorStatus.ACTIVE) continue;
      vendorId ??= row.vendorId;
    }
    roles.add(row.role);
  }
  return { sub: userId, roles: [...roles], ...(vendorId !== undefined && { vendorId }) };
}

/**
 * Narrows claims to what the app's session may carry. A storefront (`web`) session only ever gets
 * `CUSTOMER` (no platform / vendor roles, no `vendorId`), so script running on the storefront origin
 * cannot mint an admin- or vendor-capable token from its refresh cookie. `admin` keeps everything.
 */
export function scopeClaimsToApp(
  claims: AccessTokenClaimsInput,
  app: AuthApp,
): AccessTokenClaimsInput {
  if (app === 'admin') return claims;
  return {
    sub: claims.sub,
    roles: claims.roles.filter((role) => role === Role.CUSTOMER),
    ...(claims.sid !== undefined && { sid: claims.sid }),
  };
}

/**
 * The `mfa` claim (G9): users with an enabled TOTP factor carry `verified` once their session
 * passed it, `pending` until then; a user without a factor carries `enroll` when the policy
 * requires one (`ADMIN_MFA_REQUIRED` + a platform role), else nothing. Storefront tokens drop it
 * (`scopeClaimsToApp`).
 */
export function mfaClaim(
  factorEnabled: boolean,
  sessionVerified: boolean,
  enrolmentRequired = false,
): MfaClaim | undefined {
  if (!factorEnabled) return enrolmentRequired ? 'enroll' : undefined;
  return sessionVerified ? 'verified' : 'pending';
}

const PLATFORM_ROLES: ReadonlySet<Role> = new Set([Role.PLATFORM_STAFF, Role.PLATFORM_ADMIN]);

interface CurrentClaims {
  claims: AccessTokenClaimsInput;
  /** Account status (decision G7): only ACTIVE users may hold tokens. */
  status: UserStatus;
  /** Id of the user's enabled TOTP factor, null without one. */
  mfaFactorId: string | null;
}

/**
 * The account status when it blocks tokens (`BANNED` / `DELETED`), else null. Anything else —
 * `ACTIVE` — passes.
 */
export function blockedStatus(status: UserStatus | undefined): 'BANNED' | 'DELETED' | null {
  return status === 'BANNED' || status === 'DELETED' ? status : null;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface RotatedSession {
  /** null on a grace-window retry: keep the cookie the concurrent winner already set. */
  refreshToken: string | null;
  access: TokenResponse;
}

/**
 * Access JWT (15m, body → client memory) + refresh JWT (30d, HttpOnly cookie) rotated on
 * every refresh with family-based reuse detection (state in RefreshTokenStore / Redis).
 */
@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly store: RefreshTokenStore,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /**
   * Signs an access token from the user's current roles, scoped to `app` (`scopeClaimsToApp`); null
   * if the user no longer exists.
   */
  async issueAccessToken(userId: string, app: AuthApp): Promise<TokenResponse | null> {
    const current = await this.currentClaims(userId);
    if (!current || current.status !== 'ACTIVE') return null;
    return this.signAccessToken(this.sessionClaims(current, app, undefined, null));
  }

  /**
   * The user's unscoped claims from their current UserRole rows, the account status (decision
   * G7: only ACTIVE users may hold tokens) and their enabled TOTP factor (id); null if the user is
   * gone.
   */
  private async currentClaims(userId: string): Promise<CurrentClaims | null> {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        status: true,
        roles: {
          select: { role: true, vendorId: true, vendor: { select: { status: true } } },
          orderBy: { createdAt: 'asc' },
        },
        mfaFactor: { select: { id: true, enabledAt: true } },
      },
    });
    if (!user) return null;
    return {
      claims: buildClaims(user.id, user.roles),
      status: blockedStatus(user.status) ?? 'ACTIVE',
      mfaFactorId: user.mfaFactor?.enabledAt ? user.mfaFactor.id : null,
    };
  }

  /**
   * Claims for a token of session `sid` on `app`, with the `mfa` claim, scoped to the app.
   * `passedFactorId` = the factor the session passed (null: none) — verified only when it is the
   * user's current enabled factor.
   */
  private sessionClaims(
    current: CurrentClaims,
    app: AuthApp,
    sid: string | undefined,
    passedFactorId: string | null,
  ): AccessTokenClaimsInput {
    const sessionVerified = passedFactorId !== null && passedFactorId === current.mfaFactorId;
    const enrolmentRequired =
      this.env.ADMIN_MFA_REQUIRED && current.claims.roles.some((role) => PLATFORM_ROLES.has(role));
    const mfa = mfaClaim(current.mfaFactorId !== null, sessionVerified, enrolmentRequired);
    return scopeClaimsToApp(
      {
        ...current.claims,
        ...(sid !== undefined && { sid }),
        ...(mfa !== undefined && { mfa }),
      },
      app,
    );
  }

  private async signAccessToken(input: AccessTokenClaimsInput): Promise<TokenResponse> {
    const claims = AccessTokenClaimsSchema.parse(input);
    const accessToken = await this.jwt.signAsync(claims, {
      secret: this.env.JWT_ACCESS_SECRET,
      expiresIn: this.env.JWT_ACCESS_TTL,
      algorithm: ALGORITHM,
    });
    return TokenResponseSchema.parse({
      accessToken,
      tokenType: 'Bearer',
      expiresIn: this.env.JWT_ACCESS_TTL,
    });
  }

  /** Verifies an access token (signature + expiry) and returns its claims. */
  async verifyAccessToken(token: string): Promise<AccessTokenClaims> {
    const payload = await this.verify(token, this.env.JWT_ACCESS_SECRET);
    const claims = AccessTokenClaimsSchema.safeParse(payload);
    if (!claims.success) throw new DomainError('auth.error.token-invalid');
    return claims.data;
  }

  /**
   * Starts a new token family (one per login) on `app` and returns its first refresh token. The app
   * is signed into every refresh token of the family and scopes the access tokens it mints.
   */
  async startSession(userId: string, app: AuthApp, meta: SessionMeta = {}): Promise<string> {
    const familyId = ulid();
    const refreshToken = await this.signRefreshToken({
      sub: userId,
      fid: familyId,
      jti: ulid(),
      app,
    });
    await this.store.createFamily(
      familyId,
      userId,
      hashToken(refreshToken),
      this.env.JWT_REFRESH_TTL,
      { ...meta, app },
    );
    return refreshToken;
  }

  /**
   * Exchanges a refresh token for a new refresh + access token. Presenting a token that was
   * already rotated revokes the whole family (stolen-token replay), as does a deleted user —
   * except a retry of the just-rotated token within REFRESH_REUSE_GRACE_MS, which gets an access
   * token but no new refresh token (`refreshToken: null`; the winner's cookie stays current).
   */
  async rotate(presented: string, meta: SessionMeta = {}): Promise<RotatedSession> {
    const claims = await this.verifyRefreshToken(presented);

    // Everything that can fail transiently (DB) happens BEFORE the Redis swap: once the swap
    // commits, the client must receive the new cookie or its next retry would look like reuse.
    const current = await this.currentClaims(claims.sub);
    // A banned or deleted account (decision G7) loses the session for good: the family is revoked,
    // so even an unban needs a fresh sign-in.
    if (current && current.status !== 'ACTIVE') {
      await this.store.revokeFamily(claims.fid, claims.sub);
      throw new DomainError(
        current.status === 'BANNED' ? 'auth.error.account-banned' : 'auth.error.refresh-revoked',
      );
    }
    const family = await this.store.getFamily(claims.fid);
    if (!family || family.userId !== claims.sub) {
      throw new DomainError('auth.error.refresh-revoked');
    }
    // A refresh token from before sessions carried `app` cannot say which app holds it, so it is
    // scoped as the storefront. That is lossless for a customer; anyone holding another role is
    // signed out instead (both apps then show their sign-in), because a CUSTOMER-only session
    // would leave the admin console showing the portals `/auth/me` reports while every call 403s.
    const isLegacyPrivileged =
      claims.app === undefined && current?.claims.roles.some((role) => role !== Role.CUSTOMER);
    if (!current || isLegacyPrivileged) {
      await this.store.revokeFamily(claims.fid, claims.sub);
      throw new DomainError('auth.error.refresh-revoked');
    }
    const app = claims.app ?? 'web';
    // The family remembers a passed second factor: every token it mints keeps `mfa: verified`.
    const access = await this.signAccessToken(
      this.sessionClaims(current, app, claims.fid, family.mfaFactorId),
    );
    const next = await this.signRefreshToken({
      sub: claims.sub,
      fid: claims.fid,
      jti: ulid(),
      app,
    });

    const result = await this.store.rotate(
      claims.fid,
      claims.sub,
      hashToken(presented),
      hashToken(next),
      this.env.JWT_REFRESH_TTL,
      meta,
    );
    if (result === 'rotated') return { refreshToken: next, access };
    if (result === 'grace') {
      // Normally a benign concurrent refresh; logged so a replay of a stolen just-rotated token
      // inside the window (which does not revoke the family) still leaves a trace.
      this.logger.log(
        { userId: claims.sub, familyId: claims.fid },
        'refresh token grace-window retry',
      );
      return { refreshToken: null, access };
    }
    if (result === 'reused') {
      this.logger.warn(
        { userId: claims.sub, familyId: claims.fid },
        'refresh token reuse detected',
      );
    }
    throw new DomainError('auth.error.refresh-revoked');
  }

  /** Revokes the presented token's family. Invalid/expired tokens are ignored (nothing to revoke). */
  async revoke(presented: string): Promise<void> {
    let claims: RefreshTokenClaims;
    try {
      claims = await this.verifyRefreshToken(presented);
    } catch {
      return;
    }
    await this.store.revokeFamily(claims.fid, claims.sub);
  }

  /**
   * After the second factor was checked (MfaService): records on admin session `sessionId` of the
   * user that it passed factor `factorId`. A gone / foreign / storefront session → 401
   * `auth.error.refresh-revoked` (sign in again). Undo with `forgetSessionMfa`.
   */
  async markSessionMfa(userId: string, sessionId: string, factorId: string): Promise<void> {
    if (!(await this.store.markMfaVerified(sessionId, userId, factorId))) {
      throw new DomainError('auth.error.refresh-revoked');
    }
  }

  forgetSessionMfa(sessionId: string, factorId: string): Promise<void> {
    return this.store.clearMfaVerified(sessionId, factorId);
  }

  /**
   * Access token of admin session `sessionId` right after `markSessionMfa`: current roles, `mfa:
   * verified` while factor `factorId` is still the user's enabled one. It does not re-read the
   * session, so a session revoked in between still gets this one token (≤ 15 min) — its next
   * refresh fails.
   */
  async verifiedSessionToken(
    userId: string,
    sessionId: string,
    factorId: string,
  ): Promise<TokenResponse> {
    const current = await this.currentClaims(userId);
    // A banned / deleted account (decision G7) gets no token, not even right after its factor check.
    if (!current || current.status !== 'ACTIVE') {
      throw new DomainError('auth.error.refresh-revoked');
    }
    return this.signAccessToken(this.sessionClaims(current, 'admin', sessionId, factorId));
  }

  /** The admin session `sessionId` of the user, or null (gone, foreign, storefront, legacy). */
  async adminSession(userId: string, sessionId: string | undefined): Promise<SessionRecord | null> {
    if (sessionId === undefined) return null;
    const family = await this.store.getFamily(sessionId);
    return family && family.userId === userId && family.app === 'admin' ? family : null;
  }

  /** The user's live sessions, most recently used first. */
  listSessions(userId: string): Promise<SessionRecord[]> {
    return this.store.listSessions(userId);
  }

  /** Revokes one session of the user → 404 `auth.error.session-not-found` when not theirs / gone. */
  async revokeSession(userId: string, sessionId: string): Promise<void> {
    if (!(await this.store.revokeSession(userId, sessionId))) {
      throw new DomainError('auth.error.session-not-found');
    }
  }

  /**
   * Signs the user out of every session (except `keepSessionId`); returns how many were revoked.
   * For account bans (T11.4) and MFA resets — see `revokeAllForUser` in `session-index.ts`.
   */
  revokeAllForUser(userId: string, keepSessionId?: string): Promise<number> {
    return this.store.revokeAllForUser(userId, keepSessionId);
  }

  /**
   * Signs a user out everywhere right after their ban or account deletion committed (T11.4 G7).
   * Best effort: the status is already committed and every refresh re-reads it (and revokes the
   * family), so a Redis failure here only delays the revocation to each session's next use — it is
   * logged and never fails the request. Returns how many sessions were revoked (0 on failure).
   */
  async revokeAllAfterCommit(userId: string, cause: 'ban' | 'account-deletion'): Promise<number> {
    try {
      const revoked = await this.store.revokeAllForUser(userId);
      this.logger.log({ userId, cause, revoked }, 'sessions revoked');
      return revoked;
    } catch (error) {
      this.logger.error({ userId, cause, err: error }, 'session revocation failed');
      return 0;
    }
  }

  private async verifyRefreshToken(token: string): Promise<RefreshTokenClaims> {
    const payload = await this.verify(token, this.env.JWT_REFRESH_SECRET);
    const claims = RefreshTokenClaimsSchema.safeParse(payload);
    if (!claims.success) throw new DomainError('auth.error.token-invalid');
    return claims.data;
  }

  private signRefreshToken(claims: RefreshTokenClaimsInput): Promise<string> {
    return this.jwt.signAsync(RefreshTokenClaimsSchema.parse(claims), {
      secret: this.env.JWT_REFRESH_SECRET,
      expiresIn: this.env.JWT_REFRESH_TTL,
      algorithm: ALGORITHM,
    });
  }

  private async verify(token: string, secret: string): Promise<unknown> {
    try {
      return await this.jwt.verifyAsync<Record<string, unknown>>(token, {
        secret,
        algorithms: [ALGORITHM],
      });
    } catch (error) {
      if (error instanceof TokenExpiredError) throw new DomainError('auth.error.token-expired');
      throw new DomainError('auth.error.token-invalid');
    }
  }
}
