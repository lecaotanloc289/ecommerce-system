import {
  type NotificationAudience,
  NotificationDataSchema,
  type NotificationType,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import { createTranslator, fromCoreLocale, type AppLocale, type TFunction } from '@repo/i18n';
import { monotonicFactory } from 'ulid';
import type { z } from 'zod';
import type { Tx } from '../outbox/handler';

// Transactional in-app notifications (plan 2026-11-30 G6): type ORDER (or PAYOUT), no CRM consent. Written in
// the caller's transaction (an outbox event's or a job row's), so they commit exactly once with it.
// Title / body are rendered in each recipient's `primaryLocale` when written, like CRM messages.

// Monotonic: one call's rows keep their order in "newest first" lists.
const ulid = monotonicFactory();

/** Storefront path of an order (CUSTOMER audience). */
export const customerOrderPath = (orderId: string): string => `/account/orders/${orderId}`;
/** Vendor-portal path of a sub-order (VENDOR audience). */
export const vendorOrderPath = (subOrderId: string): string => `/vendor/orders/${subOrderId}`;
/** Vendor-portal path of the wallet (withdrawals). */
export const vendorWalletPath = '/vendor/wallet';

export interface Recipient {
  id: string;
  locale: AppLocale;
}

export interface OrderNotification {
  /** Transactional type; default ORDER (PAYOUT for withdrawals). */
  type?: Extract<NotificationType, 'ORDER' | 'PAYOUT'>;
  audience: NotificationAudience;
  /** Shop the order (part) belongs to; null for an order-wide buyer notification. */
  vendorId: string | null;
  linkPath: string;
  /** Validated with core `NotificationDataSchema` before it is written. */
  data: z.input<typeof NotificationDataSchema>;
  render: (t: TFunction, locale: AppLocale) => { title: string; body: string };
}

/** One ORDER (or `type`) notification per recipient, rendered in the recipient's locale. */
export async function notifyUsers(
  tx: Tx,
  recipients: readonly Recipient[],
  notification: OrderNotification,
  now?: Date,
): Promise<number> {
  if (recipients.length === 0) return 0;
  const data = NotificationDataSchema.parse(notification.data);
  const rows: Prisma.NotificationCreateManyInput[] = recipients.map((r) => {
    const { title, body } = notification.render(createTranslator(r.locale), r.locale);
    return {
      id: ulid(),
      userId: r.id,
      vendorId: notification.vendorId,
      type: notification.type ?? 'ORDER',
      audience: notification.audience,
      title: title.slice(0, 200),
      body: body.slice(0, 2000),
      linkPath: notification.linkPath,
      data,
      ...(now ? { createdAt: now } : {}),
    };
  });
  const created = await tx.notification.createMany({ data: rows });
  return created.count;
}

/** The buyer of an order as a recipient. */
export async function userRecipient(tx: Tx, userId: string): Promise<Recipient | null> {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { id: true, primaryLocale: true },
  });
  return user ? { id: user.id, locale: fromCoreLocale(user.primaryLocale) } : null;
}

/** Everyone who runs the shop: the owner and every member with a VENDOR_OWNER / VENDOR_STAFF role. */
export async function vendorMembers(
  tx: Tx,
  vendorId: string,
): Promise<(Recipient & { email: string | null; name: string })[]> {
  const users = await tx.user.findMany({
    where: {
      OR: [
        { ownedVendors: { some: { id: vendorId } } },
        { roles: { some: { vendorId, role: { in: ['VENDOR_OWNER', 'VENDOR_STAFF'] } } } },
      ],
    },
    orderBy: { id: 'asc' },
    select: { id: true, email: true, name: true, primaryLocale: true },
  });
  return users.map((u) => ({
    id: u.id,
    email: u.email,
    name: u.name,
    locale: fromCoreLocale(u.primaryLocale),
  }));
}
