import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { DomainError } from '@repo/core';
import type { FastifyRequest } from 'fastify';
import type { AuditEntry } from './audit.service';

export function pendingAuditFactory(_data: unknown, context: ExecutionContext): AuditEntry {
  const entry = context.switchToHttp().getRequest<FastifyRequest>().auditEntry;
  // Fails closed: an atomic-audit action never runs without its audit row.
  if (!entry) throw new DomainError('common.error.internal', { reason: 'audit-entry-missing' });
  return entry;
}

/**
 * The audit entry `AuditInterceptor` prepared for an `@AuditAction(…, { inTransaction: true })`
 * handler; pass it to the service, which writes it with `insertAuditLog(tx, entry)` inside its
 * business transaction.
 */
export const PendingAudit = createParamDecorator(pendingAuditFactory);
