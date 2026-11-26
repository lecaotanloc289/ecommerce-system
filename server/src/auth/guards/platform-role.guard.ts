import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DomainError, type Role } from '@repo/core';
import type { FastifyRequest } from 'fastify';
import { PrismaService } from '../../prisma/prisma.service';
import { ROLES_KEY } from '../decorators/roles.decorator';

const PLATFORM_ROLES: readonly Role[] = ['PLATFORM_STAFF', 'PLATFORM_ADMIN'];

/**
 * Re-checks in the DB that the caller still holds one of the route's `@Roles(...)` platform roles
 * (a `UserRole` row with `vendorId = NULL`): a demoted admin / staff member would otherwise keep
 * their access token's roles for up to 15 minutes. Put it on every `/v1/platform/*` controller,
 * after `JwtAuthGuard` + `RolesGuard`: `@UseGuards(JwtAuthGuard, RolesGuard, PlatformRoleGuard)`.
 * Fails closed when the route declares no platform role the token carries.
 */
@Injectable()
export class PlatformRoleGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context.switchToHttp().getRequest<FastifyRequest>();
    if (!user) throw new DomainError('common.error.unauthorized');
    const required =
      this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    const claimed = required.filter(
      (role) => PLATFORM_ROLES.includes(role) && user.roles.includes(role),
    );
    if (claimed.length === 0) throw new DomainError('common.error.forbidden');
    const held = await this.prisma.client.userRole.count({
      where: { userId: user.id, vendorId: null, role: { in: claimed } },
    });
    if (held === 0) {
      throw new DomainError('common.error.forbidden', { reason: 'platform-role-revoked' });
    }
    return true;
  }
}
