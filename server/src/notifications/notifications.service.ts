import { Injectable } from '@nestjs/common';
import {
  DomainError,
  NotificationDataSchema,
  NotificationSchema,
  type Notification,
  type NotificationAudience,
  type NotificationListQuery,
  type UnreadCount,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import { cursorPageArgs, toPage } from '../common/pagination';
import { PrismaService } from '../prisma/prisma.service';

type NotificationRow = Prisma.NotificationGetPayload<object>;

function toNotification(row: NotificationRow): Notification {
  // A payload that no longer parses must not break the whole list: read it as null.
  const data = row.data === null ? null : NotificationDataSchema.safeParse(row.data);
  return NotificationSchema.parse({
    id: row.id,
    type: row.type,
    audience: row.audience,
    vendorId: row.vendorId,
    title: row.title,
    body: row.body,
    linkPath: row.linkPath,
    data: data?.success ? data.data : null,
    readAt: row.readAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  });
}

/** `?audience=` filter: absent = every notification of the user. */
const byAudience = (audience: NotificationAudience | undefined) =>
  audience === undefined ? {} : { audience };

/**
 * In-app notifications of the signed-in user; every query is scoped by `userId` from the JWT.
 * The storefront reads `audience=CUSTOMER`, the vendor portal `audience=VENDOR` (G6).
 */
@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    userId: string,
    query: NotificationListQuery,
  ): Promise<{ items: Notification[]; nextCursor: string | null }> {
    const args = cursorPageArgs(query);
    const rows = await this.prisma.client.notification.findMany({
      ...args,
      where: { userId, ...byAudience(query.audience), ...args.where },
    });
    const page = toPage(rows, query);
    return { items: page.items.map(toNotification), nextCursor: page.nextCursor };
  }

  async unreadCount(userId: string, audience?: NotificationAudience): Promise<UnreadCount> {
    const count = await this.prisma.client.notification.count({
      where: { userId, readAt: null, ...byAudience(audience) },
    });
    return { count };
  }

  /** Idempotent: an already-read notification keeps its first `readAt`. */
  async markRead(userId: string, id: string): Promise<Notification> {
    const db = this.prisma.client;
    await db.notification.updateMany({
      where: { id, userId, readAt: null },
      data: { readAt: new Date() },
    });
    const row = await db.notification.findFirst({ where: { id, userId } });
    if (!row) throw new DomainError('notification.error.not-found');
    return toNotification(row);
  }

  async markAllRead(userId: string, audience?: NotificationAudience): Promise<void> {
    await this.prisma.client.notification.updateMany({
      where: { userId, readAt: null, ...byAudience(audience) },
      data: { readAt: new Date() },
    });
  }
}
