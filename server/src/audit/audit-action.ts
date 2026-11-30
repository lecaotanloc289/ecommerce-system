import { SetMetadata } from '@nestjs/common';

export const AUDIT_ACTION_KEY = 'audit:action';

export interface AuditActionOptions {
  /** Kind of record the action targets (`vendor`, `user`, …). */
  targetType?: string;
  /** Route param holding the target id (default: the first param of the route). */
  targetParam?: string;
  /**
   * The handler's service writes the row inside its own business transaction (atomic audit, for
   * money-moving / role-changing actions): the interceptor builds the entry BEFORE the handler and
   * hands it over through `@PendingAudit()`, the service passes it to `insertAuditLog(tx, entry)`,
   * and the interceptor writes nothing afterwards.
   */
  inTransaction?: boolean;
}

export interface AuditActionMetadata extends AuditActionOptions {
  action: string;
}

/**
 * Names what a mutation does in the audit log (decision G10), e.g.
 * `@AuditAction('user.mfa.reset', { targetType: 'user', targetParam: 'id' })`. Optional: every
 * successful mutation under `/v1/platform/*` and `/v1/vendor/*` is logged anyway, under a name
 * derived from the method and route (`deriveAuditAction`).
 */
export const AuditAction = (action: string, options: AuditActionOptions = {}) =>
  SetMetadata(AUDIT_ACTION_KEY, { action, ...options } satisfies AuditActionMetadata);

/** Route prefixes whose mutations the interceptor records. */
export const AUDITED_PREFIXES = ['/v1/platform/', '/v1/vendor/'] as const;
export const AUDITED_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function isAuditedRoute(method: string, route: string): boolean {
  return (
    AUDITED_METHODS.has(method.toUpperCase()) &&
    AUDITED_PREFIXES.some((prefix) => route.startsWith(prefix))
  );
}

function routeSegments(route: string): string[] {
  return route
    .replace(/^\/v1\//, '')
    .split('/')
    .filter((segment) => segment !== '');
}

/**
 * Fallback action name: the static segments of the route joined by dots, then `:` + the method —
 * `PATCH /v1/platform/settings` → `platform.settings:patch`,
 * `POST /v1/platform/vendors/:id/suspend` → `platform.vendors.suspend:post`. Deterministic, so
 * filters keep working; explicit `@AuditAction` names never contain `:`.
 */
export function deriveAuditAction(method: string, route: string): string {
  const statics = routeSegments(route).filter((segment) => !segment.startsWith(':'));
  return `${statics.join('.')}:${method.toLowerCase()}`;
}

export interface AuditTarget {
  targetType: string | null;
  targetId: string | null;
}

/**
 * Target of a mutation: the explicit options, else the first route param and the static segment
 * before it (`/platform/vendors/:id/suspend` → `vendors` / params.id), else — for a create without
 * params — the last static segment and the `id` of the response body.
 */
export function deriveAuditTarget(
  route: string,
  params: Record<string, string>,
  responseBody: unknown,
  options: AuditActionOptions = {},
): AuditTarget {
  const segments = routeSegments(route);
  const paramIndex = options.targetParam
    ? segments.indexOf(`:${options.targetParam}`)
    : segments.findIndex((segment) => segment.startsWith(':'));
  if (paramIndex >= 0) {
    const name = segments[paramIndex]?.slice(1) ?? '';
    const before = segments[paramIndex - 1];
    return {
      targetType: options.targetType ?? (before && !before.startsWith(':') ? before : null),
      targetId: params[name] ?? null,
    };
  }
  const statics = segments.filter((segment) => !segment.startsWith(':'));
  const bodyId =
    typeof responseBody === 'object' &&
    responseBody !== null &&
    'id' in responseBody &&
    typeof responseBody.id === 'string'
      ? responseBody.id
      : null;
  return { targetType: options.targetType ?? statics.at(-1) ?? null, targetId: bodyId };
}
