import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type AuditLogListQuery,
  type AuditLogPage,
  AuditLogPageSchema,
  type AuditLogSchema,
  type Role,
  type VendorAuditLogListQuery,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import type { FastifyRequest } from 'fastify';
import { ulid } from 'ulid';
import type { z } from 'zod';
import { trustedProxyHops } from '../common/api-proxy';
import { cursorPageArgs, toPage } from '../common/pagination';
import { clientIp } from '../common/rate-limit';
import { ENV } from '../config/config.module';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import type { AuditJson } from './audit-redaction';

/** Who / where of an audit entry, taken from the request (never from the body). */
export interface AuditContext {
  actorId: string | null;
  actorRoles: readonly Role[];
  vendorId: string | null;
  requestId: string | null;
  ip: string | null;
}

export interface AuditEntry extends AuditContext {
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  /** Already redacted (`redactForAudit`) — never pass raw request bodies. */
  metadata?: { [key: string]: AuditJson };
}

type AuditRow = Prisma.AuditLogGetPayload<object>;
/** Unbranded row shape; the page schema parse brands the ids. */
type AuditLogInput = z.input<typeof AuditLogSchema>;

/**
 * Appends one audit row through `db`. Services whose handler is `@AuditAction(…, { inTransaction:
 * true })` call it with their own transaction client and the request's `@PendingAudit()` entry,
 * so the row commits — or rolls back — with the action it describes.
 */
export async function insertAuditLog(
  db: Prisma.TransactionClient,
  entry: AuditEntry,
): Promise<void> {
  await db.auditLog.create({
    data: {
      id: ulid(),
      actorId: entry.actorId,
      actorRoles: [...entry.actorRoles],
      vendorId: entry.vendorId,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      requestId: entry.requestId,
      ip: entry.ip,
      metadata: entry.metadata ?? {},
    },
  });
}

/** `entry` with `metadata.result` (ids the action created, e.g. `{ refundId }`). */
export function withAuditResult(
  entry: AuditEntry,
  result: { [key: string]: AuditJson },
): AuditEntry {
  return { ...entry, metadata: { ...entry.metadata, result } };
}

function toRecord(value: Prisma.JsonValue): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...value } : {};
}

/**
 * Append-only audit log (decision G10). `record` is the only writer; there is deliberately no
 * update or delete. Lists are cursor pages, newest first.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  /** Actor, roles, vendor (only for `/v1/vendor/*` routes), request id and client IP. */
  contextFrom(request: FastifyRequest, options: { vendorScoped?: boolean } = {}): AuditContext {
    return {
      actorId: request.user?.id ?? null,
      actorRoles: request.user?.roles ?? [],
      vendorId: options.vendorScoped ? (request.user?.vendorId ?? null) : null,
      requestId: typeof request.id === 'string' ? request.id : null,
      ip: clientIp(request, trustedProxyHops(request, this.env)),
    };
  }

  /** Inserts one entry, inside `db` when given (a transaction), else on its own. */
  async record(
    entry: AuditEntry,
    db: Prisma.TransactionClient = this.prisma.client,
  ): Promise<void> {
    await insertAuditLog(db, entry);
  }

  /** Like `record`, but a failure is logged instead of thrown (the action already happened). */
  async recordSafely(entry: AuditEntry): Promise<void> {
    try {
      await this.record(entry);
    } catch (error) {
      this.logger.error({ err: error, action: entry.action }, 'audit log write failed');
    }
  }

  /** Platform console: every entry, all filters, actor email + IP included. */
  async list(query: AuditLogListQuery): Promise<AuditLogPage> {
    return this.page(
      query,
      {
        ...(query.vendorId !== undefined && { vendorId: query.vendorId }),
        ...(query.targetType !== undefined && { targetType: query.targetType }),
        ...(query.targetId !== undefined && { targetId: query.targetId }),
      },
      { full: true },
    );
  }

  /** A shop's own log: entries of `vendorId` only; no actor emails, no IPs. */
  async listForVendor(vendorId: string, query: VendorAuditLogListQuery): Promise<AuditLogPage> {
    return this.page(query, { vendorId }, { full: false });
  }

  private async page(
    query: VendorAuditLogListQuery,
    scope: Prisma.AuditLogWhereInput,
    { full }: { full: boolean },
  ): Promise<AuditLogPage> {
    const args = cursorPageArgs(query);
    const rows = await this.prisma.client.auditLog.findMany({
      ...args,
      where: {
        ...scope,
        ...(query.actorId !== undefined && { actorId: query.actorId }),
        ...(query.action !== undefined && { action: { startsWith: query.action } }),
        ...((query.from !== undefined || query.to !== undefined) && {
          createdAt: {
            ...(query.from !== undefined && { gte: new Date(query.from) }),
            ...(query.to !== undefined && { lte: new Date(query.to) }),
          },
        }),
        ...args.where,
      },
    });
    const page = toPage(rows, query);
    const actorIds = [...new Set(page.items.flatMap((row) => (row.actorId ? [row.actorId] : [])))];
    const actors = await this.prisma.client.user.findMany({
      where: { id: { in: actorIds } },
      select: { id: true, name: true, email: true },
    });
    const byId = new Map(actors.map((actor) => [actor.id, actor]));
    return AuditLogPageSchema.parse({
      items: page.items.map((row) => this.toAuditLog(row, byId, full)),
      nextCursor: page.nextCursor,
    });
  }

  private toAuditLog(
    row: AuditRow,
    actors: ReadonlyMap<string, { name: string; email: string | null }>,
    full: boolean,
  ): AuditLogInput {
    const actor = row.actorId ? actors.get(row.actorId) : undefined;
    return {
      id: row.id,
      actorId: row.actorId,
      actorName: actor?.name ?? null,
      actorEmail: full ? (actor?.email ?? null) : null,
      actorRoles: row.actorRoles,
      vendorId: row.vendorId,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      requestId: row.requestId,
      ip: full ? row.ip : null,
      metadata: toRecord(row.metadata),
      createdAt: row.createdAt.toISOString(),
    };
  }
}
