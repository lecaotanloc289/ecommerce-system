import { Injectable } from '@nestjs/common';
import {
  DomainError,
  type RevokeSessionsResult,
  type UserSessionList,
  UserSessionListSchema,
} from '@repo/core';
import type { FastifyRequest } from 'fastify';
import type { AuthUser } from '../auth/auth.schemas';
import type { SessionRecord } from '../auth/session-index';
import { TokenService } from '../auth/token.service';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

/**
 * The caller's own login sessions (refresh-token families in the Redis session index). Every call
 * is scoped by `req.user.id`; another user's session id is 404 `auth.error.session-not-found`.
 * Revocations are written to the audit log.
 */
@Injectable()
export class SessionsService {
  constructor(
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
  ) {}

  async list(user: AuthUser): Promise<UserSessionList> {
    const [sessions, factor] = await Promise.all([
      this.tokens.listSessions(user.id),
      this.prisma.client.mfaFactor.findUnique({
        where: { userId: user.id },
        select: { id: true, enabledAt: true },
      }),
    ]);
    // A session counts as verified only for the user's current enabled factor.
    const factorId = factor?.enabledAt ? factor.id : null;
    return UserSessionListSchema.parse({
      items: sessions.map((session) => this.toDto(session, user.sessionId, factorId)),
    });
  }

  async revoke(user: AuthUser, sessionId: string, request: FastifyRequest): Promise<void> {
    await this.tokens.revokeSession(user.id, sessionId);
    await this.audit.recordSafely({
      ...this.audit.contextFrom(request),
      action: 'session.revoke',
      targetType: 'session',
      targetId: sessionId,
      metadata: { current: sessionId === user.sessionId },
    });
  }

  /**
   * Signs out every OTHER session of the caller (this one ends with `POST /auth/logout`). A token
   * without `sid` cannot say which session to keep → 401 `auth.error.token-invalid`, which the SDK
   * answers with a refresh (the new token has it) and a retry.
   */
  async revokeOthers(user: AuthUser, request: FastifyRequest): Promise<RevokeSessionsResult> {
    if (user.sessionId === undefined) throw new DomainError('auth.error.token-invalid');
    const revoked = await this.tokens.revokeAllForUser(user.id, user.sessionId);
    await this.audit.recordSafely({
      ...this.audit.contextFrom(request),
      action: 'session.revoke-all',
      targetType: 'user',
      targetId: user.id,
      metadata: { revoked },
    });
    return { revoked };
  }

  private toDto(session: SessionRecord, currentId: string | undefined, factorId: string | null) {
    return {
      id: session.familyId,
      app: session.app,
      createdAt: iso(session.createdAt),
      lastUsedAt: iso(session.lastUsedAt),
      ip: session.ip,
      userAgent: session.userAgent,
      mfaVerified: factorId !== null && session.mfaFactorId === factorId,
      current: session.familyId === currentId,
    };
  }
}
