import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DomainError, type Role } from '@repo/core';
import type { FastifyRequest } from 'fastify';
import { ENV } from '../../config/config.module';
import type { Env } from '../../config/env';
import type { AuthUser } from '../auth.schemas';
import { ROLES_KEY } from '../decorators/roles.decorator';

/** Roles of the two admin portals: routes allowing only these are "privileged" (MFA policy). */
const PRIVILEGED_ROLES: ReadonlySet<Role> = new Set([
  'VENDOR_OWNER',
  'VENDOR_STAFF',
  'PLATFORM_STAFF',
  'PLATFORM_ADMIN',
]);
const PLATFORM_ROLES: ReadonlySet<Role> = new Set(['PLATFORM_STAFF', 'PLATFORM_ADMIN']);

/**
 * Second-factor policy (decision G9), applied by RolesGuard to **privileged routes** — routes whose
 * `@Roles` list only vendor / platform roles (every `/v1/vendor/*` and `/v1/platform/*` handler,
 * present and future). Routes that also admit CUSTOMER (`/auth/me`, `/me/*`, the MFA endpoints)
 * are never gated, so a user can always reach the screens that let them pass the factor.
 *
 * - The token says `mfa: pending` (the user enabled TOTP, this session did not pass it) → 403
 *   `auth.error.mfa-required {reason: 'verification-required'}` — opt-in factors (shop owners) are
 *   enforced too.
 * - `adminMfaRequired` and the route is reached through a platform role without `mfa: verified` →
 *   403 `auth.error.mfa-required {reason: 'enrollment-required'}` (no factor: claim absent or
 *   `enroll`).
 */
export function assertMfaPolicy(
  required: readonly Role[],
  user: Pick<AuthUser, 'roles' | 'mfa'>,
  adminMfaRequired: boolean,
): void {
  if (required.length === 0 || !required.every((role) => PRIVILEGED_ROLES.has(role))) return;
  if (user.mfa === 'verified') return;
  if (user.mfa === 'pending') {
    throw new DomainError('auth.error.mfa-required', { reason: 'verification-required' });
  }
  const viaPlatformRole = required.some(
    (role) => PLATFORM_ROLES.has(role) && user.roles.includes(role),
  );
  if (adminMfaRequired && viaPlatformRole) {
    throw new DomainError('auth.error.mfa-required', { reason: 'enrollment-required' });
  }
}

/**
 * Allows the request when `request.user` holds at least one of the `@Roles(...)` declared on the
 * handler (or, failing that, the controller), then applies the second-factor policy
 * (`assertMfaPolicy`). Fails closed: no `@Roles` → forbidden, so a forgotten declaration can't
 * expose a route; use `@Roles(...ALL_ROLES)` for "any signed-in user".
 * Must run after JwtAuthGuard: `@UseGuards(JwtAuthGuard, RolesGuard)`.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(ENV) private readonly env: Env,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest<FastifyRequest>().user;
    if (!user) throw new DomainError('common.error.unauthorized');

    const required = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required?.some((role) => user.roles.includes(role))) {
      throw new DomainError('common.error.forbidden');
    }
    assertMfaPolicy(required, user, this.env.ADMIN_MFA_REQUIRED);
    return true;
  }
}
