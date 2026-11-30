import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import type { AuthApp } from '../src/auth/auth.schemas';
import type { SessionRecord } from '../src/auth/session-index';
import { parseEnv, type Env } from '../src/config/env';
import {
  REFRESH_REUSE_GRACE_MS,
  type RefreshTokenStore,
  type RotateResult,
} from '../src/auth/refresh-token.store';

export function testEnv(overrides: Record<string, string> = {}): Env {
  return parseEnv({
    NODE_ENV: 'test',
    REDIS_URL: 'redis://localhost:6379',
    JWT_ACCESS_SECRET: 'test-access-secret-0123456789abcdef',
    JWT_REFRESH_SECRET: 'test-refresh-secret-0123456789abcdef',
    CRM_UNSUBSCRIBE_SECRET: 'test-crm-unsubscribe-secret-0123456789',
    GOOGLE_OAUTH_CLIENT_ID: 'google-id',
    GOOGLE_OAUTH_CLIENT_SECRET: 'google-secret',
    FACEBOOK_OAUTH_CLIENT_ID: 'facebook-id',
    FACEBOOK_OAUTH_CLIENT_SECRET: 'facebook-secret',
    S3_ACCESS_KEY_ID: 'test-s3-key',
    S3_SECRET_ACCESS_KEY: 'test-s3-secret',
    VNPAY_TMN_CODE: 'TESTTMN1',
    VNPAY_HASH_SECRET: 'test-vnpay-hash-secret',
    STRIPE_SECRET_KEY: 'sk_test_dummy',
    STRIPE_WEBHOOK_SECRET: 'whsec_test_secret',
    ...overrides,
  });
}

interface FamilyState {
  userId: string;
  current: string;
  ttl: number;
  prev?: string;
  rotatedAt?: number;
  app?: AuthApp;
  mfa?: string;
}

/** Same contract as RefreshTokenStore (grace window, reuse → delete family), backed by a Map. */
export class InMemoryRefreshTokenStore implements Pick<
  RefreshTokenStore,
  | 'createFamily'
  | 'rotate'
  | 'revokeFamily'
  | 'getFamily'
  | 'markMfaVerified'
  | 'clearMfaVerified'
  | 'listSessions'
  | 'revokeSession'
  | 'revokeAllForUser'
> {
  readonly families = new Map<string, FamilyState>();
  /** Test clock; advance past REFRESH_REUSE_GRACE_MS to make a replay count as reuse. */
  now: () => number = () => Date.now();

  createFamily(
    familyId: string,
    userId: string,
    tokenHash: string,
    ttl: number,
    session?: { app: AuthApp },
  ): Promise<void> {
    this.families.set(familyId, {
      userId,
      current: tokenHash,
      ttl,
      ...(session && { app: session.app }),
    });
    return Promise.resolve();
  }

  rotate(
    familyId: string,
    _userId: string,
    presented: string,
    next: string,
    ttl: number,
  ): Promise<RotateResult> {
    return Promise.resolve(this.rotateSync(familyId, presented, next, ttl));
  }

  private rotateSync(familyId: string, presented: string, next: string, ttl: number): RotateResult {
    const family = this.families.get(familyId);
    if (!family) return 'missing';
    const now = this.now();
    if (family.current === presented) {
      this.families.set(familyId, {
        ...family,
        current: next,
        prev: presented,
        rotatedAt: now,
        ttl,
      });
      return 'rotated';
    }
    if (
      family.prev === presented &&
      family.rotatedAt !== undefined &&
      now - family.rotatedAt <= REFRESH_REUSE_GRACE_MS
    ) {
      return 'grace';
    }
    this.families.delete(familyId);
    return 'reused';
  }

  revokeFamily(familyId: string): Promise<void> {
    this.families.delete(familyId);
    return Promise.resolve();
  }

  getFamily(familyId: string): Promise<SessionRecord | null> {
    const family = this.families.get(familyId);
    return Promise.resolve(family ? this.toRecord(familyId, family) : null);
  }

  markMfaVerified(familyId: string, userId: string, factorId: string): Promise<boolean> {
    const family = this.families.get(familyId);
    if (family?.userId !== userId || family.app !== 'admin') return Promise.resolve(false);
    family.mfa = factorId;
    return Promise.resolve(true);
  }

  clearMfaVerified(familyId: string, factorId: string): Promise<void> {
    const family = this.families.get(familyId);
    if (family?.mfa === factorId) delete family.mfa;
    return Promise.resolve();
  }

  listSessions(userId: string): Promise<SessionRecord[]> {
    return Promise.resolve(
      [...this.families]
        .filter(([, family]) => family.userId === userId)
        .map(([id, family]) => this.toRecord(id, family)),
    );
  }

  revokeSession(userId: string, familyId: string): Promise<boolean> {
    if (this.families.get(familyId)?.userId !== userId) return Promise.resolve(false);
    this.families.delete(familyId);
    return Promise.resolve(true);
  }

  revokeAllForUser(userId: string, keepFamilyId?: string): Promise<number> {
    let revoked = 0;
    for (const [id, family] of this.families) {
      if (family.userId === userId && id !== keepFamilyId) {
        this.families.delete(id);
        revoked += 1;
      }
    }
    return Promise.resolve(revoked);
  }

  private toRecord(familyId: string, family: FamilyState): SessionRecord {
    return {
      familyId,
      userId: family.userId,
      app: family.app ?? null,
      createdAt: null,
      lastUsedAt: family.rotatedAt ?? null,
      ip: null,
      userAgent: null,
      mfaFactorId: family.mfa ?? null,
    };
  }

  /** Move the clock past the grace window. */
  skipGraceWindow() {
    const later = Date.now() + REFRESH_REUSE_GRACE_MS + 1_000;
    this.now = () => later;
  }
}
export interface FakeRequest {
  headers: Record<string, string | undefined>;
  cookies: Record<string, string | undefined>;
  query: Record<string, string | undefined>;
  user?: unknown;
  oauthProfile?: unknown;
}

export function fakeRequest(partial: Partial<FakeRequest> = {}): FakeRequest {
  return { headers: {}, cookies: {}, query: {}, ...partial };
}

export function fakeReply() {
  return {
    setCookie: jest.fn(),
    clearCookie: jest.fn(),
    code: jest.fn(),
    send: jest.fn(),
    redirect: jest.fn(),
  };
}

export function httpContext(
  request: object,
  reply: object = fakeReply(),
  target?: { cls: new (...args: never[]) => object; handler: (...args: never[]) => unknown },
): ExecutionContextHost {
  const ctx = new ExecutionContextHost([request, reply], target?.cls, target?.handler);
  ctx.setType('http');
  return ctx;
}
