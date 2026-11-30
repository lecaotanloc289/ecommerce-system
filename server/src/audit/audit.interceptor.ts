import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  Logger,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { type Observable, mergeMap } from 'rxjs';
import { IDEMPOTENT_REPLAYED_HEADER } from '../common/idempotency/idempotency.interceptor';
import {
  AUDIT_ACTION_KEY,
  type AuditActionMetadata,
  deriveAuditAction,
  deriveAuditTarget,
  isAuditedRoute,
} from './audit-action';
import { redactForAudit } from './audit-redaction';
import { type AuditEntry, AuditService } from './audit.service';

function stringParams(params: unknown): Record<string, string> {
  if (typeof params !== 'object' || params === null) return {};
  return Object.fromEntries(
    Object.entries(params).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

/**
 * Global (APP_INTERCEPTOR) audit trail of decision G10: after every **successful** POST / PUT /
 * PATCH / DELETE under `/v1/platform/*` or `/v1/vendor/*` by a signed-in user it appends one
 * `audit_logs` row — routes added later are covered without touching them. Action = the handler's
 * `@AuditAction()` or `deriveAuditAction(method, route)`; target from the options, the first route
 * param or the created record's `id`; metadata = method, route, params and the request body
 * redacted by `redactForAudit`. Not recorded: errors (the handler threw, or answered with a status
 * ≥ 400 through a passthrough reply — Nest applies the `@HttpCode` status before interceptors run,
 * so a handler can only change it itself), idempotent replays (no new mutation) and
 * unauthenticated calls (webhooks).
 *
 * Default: the row is written after the handler, outside its transaction (a failed write is logged
 * and never fails the response). `@AuditAction(…, { inTransaction: true })` handlers instead get
 * the entry before they run (`request.auditEntry` → `@PendingAudit()`) and write it inside their
 * own transaction, so the row and the action commit together.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();
    const route = request.routeOptions.url ?? request.url;
    if (!isAuditedRoute(request.method, route)) return next.handle();
    const explicit = this.reflector.getAllAndOverride<AuditActionMetadata | undefined>(
      AUDIT_ACTION_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (explicit?.inTransaction) {
      if (request.user) request.auditEntry = this.entry(request, route, undefined, explicit);
      return next.handle();
    }
    return next.handle().pipe(
      mergeMap(async (body: unknown) => {
        const replayed = reply.getHeader(IDEMPOTENT_REPLAYED_HEADER) === 'true';
        if (request.user && !replayed && reply.statusCode < 400) {
          await this.write(request, route, body, explicit);
        }
        return body;
      }),
    );
  }

  private entry(
    request: FastifyRequest,
    route: string,
    responseBody: unknown,
    explicit: AuditActionMetadata | undefined,
  ): AuditEntry {
    const params = stringParams(request.params);
    return {
      ...this.audit.contextFrom(request, { vendorScoped: route.startsWith('/v1/vendor/') }),
      action: explicit?.action ?? deriveAuditAction(request.method, route),
      ...deriveAuditTarget(route, params, responseBody, explicit),
      metadata: {
        method: request.method,
        route,
        params,
        body: redactForAudit(request.body),
      },
    };
  }

  private async write(
    request: FastifyRequest,
    route: string,
    responseBody: unknown,
    explicit: AuditActionMetadata | undefined,
  ): Promise<void> {
    try {
      await this.audit.record(this.entry(request, route, responseBody, explicit));
    } catch (error) {
      this.logger.error({ err: error, route }, 'audit log write failed');
    }
  }
}
