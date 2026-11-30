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
  RefreshTokenClaimsSchema,
  type RefreshTokenClaims,
  type RefreshTokenClaimsInput,
} from './auth.schemas';
import { RefreshTokenStore } from './refresh-token.store';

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
  return { sub: claims.sub, roles: claims.roles.filter((role) => role === Role.CUSTOMER) };
}

interface CurrentClaims {
  claims: AccessTokenClaimsInput;
  status: UserStatus;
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
    return this.signAccessToken(scopeClaimsToApp(current.claims, app));
  }

  /**
   * The user's unscoped claims from their current UserRole rows plus the account status (decision
   * G7: only ACTIVE users may hold tokens); null if the user is gone.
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
      },
    });
    if (!user) return null;
    return {
      claims: buildClaims(user.id, user.roles),
      status: blockedStatus(user.status) ?? 'ACTIVE',
    };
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
  async startSession(userId: string, app: AuthApp): Promise<string> {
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
    );
    return refreshToken;
  }

  /**
   * Exchanges a refresh token for a new refresh + access token. Presenting a token that was
   * already rotated revokes the whole family (stolen-token replay), as does a deleted user —
   * except a retry of the just-rotated token within REFRESH_REUSE_GRACE_MS, which gets an access
   * token but no new refresh token (`refreshToken: null`; the winner's cookie stays current).
   */
  async rotate(presented: string): Promise<RotatedSession> {
    const claims = await this.verifyRefreshToken(presented);

    // Everything that can fail transiently (DB) happens BEFORE the Redis swap: once the swap
    // commits, the client must receive the new cookie or its next retry would look like reuse.
    const user = await this.currentClaims(claims.sub);
    // A banned or deleted account (decision G7) loses the session for good: the family is revoked,
    // so even an unban needs a fresh sign-in.
    if (user && user.status !== 'ACTIVE') {
      await this.store.revokeFamily(claims.fid);
      throw new DomainError(
        user.status === 'BANNED' ? 'auth.error.account-banned' : 'auth.error.refresh-revoked',
      );
    }
    const current = user?.claims;
    // A refresh token from before sessions carried `app` cannot say which app holds it, so it is
    // scoped as the storefront. That is lossless for a customer; anyone holding another role is
    // signed out instead (both apps then show their sign-in), because a CUSTOMER-only session
    // would leave the admin console showing the portals `/auth/me` reports while every call 403s.
    const isLegacyPrivileged =
      claims.app === undefined && current?.roles.some((role) => role !== Role.CUSTOMER);
    if (!current || isLegacyPrivileged) {
      await this.store.revokeFamily(claims.fid);
      throw new DomainError('auth.error.refresh-revoked');
    }
    const app = claims.app ?? 'web';
    const access = await this.signAccessToken(scopeClaimsToApp(current, app));
    const next = await this.signRefreshToken({
      sub: claims.sub,
      fid: claims.fid,
      jti: ulid(),
      app,
    });

    const result = await this.store.rotate(
      claims.fid,
      hashToken(presented),
      hashToken(next),
      this.env.JWT_REFRESH_TTL,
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
    await this.store.revokeFamily(claims.fid);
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
