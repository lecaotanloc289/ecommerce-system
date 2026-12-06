import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { DomainError } from '@repo/core';
import type { FastifyRequest } from 'fastify';
import { TokenService } from '../token.service';
import { UserAccessStore } from '../user-access.store';

const BEARER = /^Bearer ([^\s]+)$/i;

/**
 * Verifies `Authorization: Bearer <access JWT>` (via @nestjs/jwt) and sets `request.user`.
 * Missing header → `common.error.unauthorized`; bad/expired token → `auth.error.token-*`.
 * A still-valid token of a banned user → 403 `auth.error.account-banned`, of a deleted account →
 * 401 `common.error.unauthorized` (Redis flag from `UserAccessStore`, decision G7).
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly tokens: TokenService,
    private readonly access: UserAccessStore,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FastifyRequest>();
    const token = BEARER.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new DomainError('common.error.unauthorized');

    const claims = await this.tokens.verifyAccessToken(token);
    const blocked = await this.access.blockedState(claims.sub);
    if (blocked === 'BANNED') throw new DomainError('auth.error.account-banned');
    if (blocked === 'DELETED') throw new DomainError('common.error.unauthorized');
    request.user = {
      id: claims.sub,
      roles: claims.roles,
      ...(claims.vendorId !== undefined && { vendorId: claims.vendorId }),
      ...(claims.sid !== undefined && { sessionId: claims.sid }),
      ...(claims.mfa !== undefined && { mfa: claims.mfa }),
    };
    return true;
  }
}
