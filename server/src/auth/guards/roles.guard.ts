import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DomainError, type Role } from '@repo/core';
import type { FastifyRequest } from 'fastify';
import { ENV } from '../../config/config.module';
import type { Env } from '../../config/env';
import type { AuthUser } from '../auth.schemas';
import { MFA_EXEMPT_KEY } from '../decorators/mfa-exempt.decorator';
import { ROLES_KEY } from '../decorators/roles.decorator';

/** Roles of the two admin portals: reaching a route through one of them is "privileged". */
const PRIVILEGED_ROLES: ReadonlySet<Role> = new Set([
  'VENDOR_OWNER',
  'VENDOR_STAFF',
  'PLATFORM_STAFF',
  'PLATFORM_ADMIN',
]);
const PLATFORM_ROLES: ReadonlySet<Role> = new Set(['PLATFORM_STAFF', 'PLATFORM_ADMIN']);

/**
 * Second-factor policy (decision G9), applied by RolesGuard to every route the user reaches
 * **through a vendor / platform role**: the route's `@Roles` list a privileged role that the
 * token holds. That covers every `/v1/vendor/*` and `/v1/platform/*` handler, present and future,
 * and also routes that mix roles (`@Roles(...ALL_ROLES)` like `/me/sessions`, or
 * `CUSTOMER` + vendor roles like `/uploads/presign`) whenever the caller holds such a role. A
 * route that admits only CUSTOMER (cart, checkout, invitation accept) is never gated, and neither
 * is a storefront (`web`) session: its token only ever carries `CUSTOMER`. `@MfaExempt()` routes
 * (`/auth/me`, `/auth/mfa/*`) are skipped so a session can always reach the screens that pass it.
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
  const via = required.filter((role) => PRIVILEGED_ROLES.has(role) && user.roles.includes(role));
  if (via.length === 0) return;
  if (user.mfa === 'verified') return;
  if (user.mfa === 'pending') {
    throw new DomainError('auth.error.mfa-required', { reason: 'verification-required' });
  }
  if (adminMfaRequired && via.some((role) => PLATFORM_ROLES.has(role))) {
    throw new DomainError('auth.error.mfa-required', { reason: 'enrollment-required' });
  }
}

/**
 * Allows the request when `request.user` holds at least one of the `@Roles(...)` declared on the
 * handler (or, failing that, the controller), then applies the second-factor policy
 * (`assertMfaPolicy`) unless the route is `@MfaExempt()`. Fails closed: no `@Roles` → forbidden,
 * so a forgotten declaration can't expose a route; use `@Roles(...ALL_ROLES)` for "any signed-in
 * user". Must run after JwtAuthGuard: `@UseGuards(JwtAuthGuard, RolesGuard)`.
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

    const targets = [context.getHandler(), context.getClass()];
    const required = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, targets);
    if (!required?.some((role) => user.roles.includes(role))) {
      throw new DomainError('common.error.forbidden');
    }
    if (!this.reflector.getAllAndOverride<boolean | undefined>(MFA_EXEMPT_KEY, targets)) {
      assertMfaPolicy(required, user, this.env.ADMIN_MFA_REQUIRED);
    }
    return true;
  }
}
