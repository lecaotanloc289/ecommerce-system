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
import { AuditService } from './audit.service';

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
 * redacted by `redactForAudit`. Not recorded: errors (the handler threw), idempotent replays (no
 * new mutation) and unauthenticated calls (webhooks). The row is written after the handler,
 * outside its transaction: a failed write is logged and never fails the response.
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

  private async write(
    request: FastifyRequest,
    route: string,
    responseBody: unknown,
    explicit: AuditActionMetadata | undefined,
  ): Promise<void> {
    try {
      const params = stringParams(request.params);
      const target = deriveAuditTarget(route, params, responseBody, explicit);
      await this.audit.record({
        ...this.audit.contextFrom(request, { vendorScoped: route.startsWith('/v1/vendor/') }),
        action: explicit?.action ?? deriveAuditAction(request.method, route),
        ...target,
        metadata: {
          method: request.method,
          route,
          params,
          body: redactForAudit(request.body),
        },
      });
    } catch (error) {
      this.logger.error({ err: error, route }, 'audit log write failed');
    }
  }
}
