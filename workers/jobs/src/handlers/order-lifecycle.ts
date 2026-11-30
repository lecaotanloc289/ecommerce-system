import {
  formatOrderCode,
  Money,
  OUTBOX_EVENT_SCHEMAS,
  subOrderPaid,
  subOrderSlaDeadline,
  type SubOrderStatus,
} from '@repo/core';
import { toMoney } from '@repo/db';
import {
  type AppLocale,
  formatDateTime,
  formatMoney,
  fromCoreLocale,
  REFUND_REASON_KEYS,
} from '@repo/i18n';
import type { EmailContent, Mailer } from '../email/mailer';
import {
  orderUrl,
  renderRefundSucceeded,
  renderSubOrderRefunded,
  renderVendorNewOrder,
} from '../email/templates';
import {
  customerOrderPath,
  notifyUsers,
  userRecipient,
  vendorMembers,
  vendorOrderPath,
} from '../notifications/order-notifications';
import { PermanentError } from '../outbox/errors';
import { defineHandler, type HandlerContext, type OutboxHandler, type Tx } from '../outbox/handler';

// Order lifecycle notifications + emails (plan 2026-11-30 G6). In-app notifications are DB writes
// through `ctx.tx` (exactly once with the event); emails are at-least-once and always come last in
// a `fanOut`, so a mail failure rolls the notification back with the event and both are retried.

export interface OrderLifecycleDeps {
  mailer: Mailer;
  webOrigin: string;
  adminOrigin: string;
}

/** Customer-visible statuses that produce a "your order moved" notification. */
type NotifiedStatus = Extract<SubOrderStatus, 'PROCESSING' | 'SHIPPED' | 'DELIVERED' | 'COMPLETED'>;

const STATUS_COPY = {
  PROCESSING: [
    'orderLifecycle.notification.processingTitle',
    'orderLifecycle.notification.processingBody',
  ],
  SHIPPED: ['orderLifecycle.notification.shippedTitle', 'orderLifecycle.notification.shippedBody'],
  DELIVERED: [
    'orderLifecycle.notification.deliveredTitle',
    'orderLifecycle.notification.deliveredBody',
  ],
  COMPLETED: [
    'orderLifecycle.notification.completedTitle',
    'orderLifecycle.notification.completedBody',
  ],
} as const;

/** DELIVERED set by the SLA job (no carrier confirmation): "not received yet? contact us". */
const AUTO_DELIVERED_COPY = [
  'orderLifecycle.notification.deliveredTitle',
  'orderLifecycle.notification.autoDeliveredBody',
] as const;

const SUB_ORDER_SELECT = {
  id: true,
  orderId: true,
  vendorId: true,
  status: true,
  currency: true,
  subtotalAmount: true,
  shippingAmount: true,
  discountAmount: true,
  platformDiscountAmount: true,
  paidAt: true,
  acceptedAt: true,
  shippedAt: true,
  refundReason: true,
  refundNote: true,
  order: { select: { customerId: true } },
  vendor: { select: { displayName: true } },
} as const;

/** The sub-order, checked against the ids the event names (else dead-letter). */
async function loadSubOrder(tx: Tx, subOrderId: string, orderId: string) {
  const so = await tx.subOrder.findUnique({ where: { id: subOrderId }, select: SUB_ORDER_SELECT });
  if (!so || so.orderId !== orderId) throw new PermanentError(`sub-order ${subOrderId} not found`);
  return so;
}

type SubOrderRow = Awaited<ReturnType<typeof loadSubOrder>>;

/** paid_i of a sub-order (what the buyer paid for it, D7). */
function paidOf(so: SubOrderRow) {
  return subOrderPaid({
    subtotal: toMoney(so.subtotalAmount, so.currency),
    shipping: toMoney(so.shippingAmount, so.currency),
    vendorDiscount: toMoney(so.discountAmount, so.currency),
    platformDiscount: toMoney(so.platformDiscountAmount, so.currency),
  });
}

/** The SLA windows; null without a settings row (the deadline is then just not shown). */
function slaSettings(tx: Tx) {
  return tx.platformSettings.findFirst({
    orderBy: { createdAt: 'asc' },
    select: { vendorAcceptHours: true, vendorShipHours: true, autoDeliverDays: true },
  });
}

type TitleKey = (typeof STATUS_COPY)[NotifiedStatus][0];
type BodyKey = (typeof STATUS_COPY)[NotifiedStatus][1] | (typeof AUTO_DELIVERED_COPY)[1];

/** The accept deadline of a sub-order still waiting for the shop; null once it left PAID. */
function acceptDeadline(
  so: SubOrderRow,
  sla: Awaited<ReturnType<typeof slaSettings>>,
): Date | null {
  const deadline = sla ? subOrderSlaDeadline(so, sla) : null;
  return deadline?.kind === 'ACCEPT' ? deadline.dueAt : null;
}

/** Buyer notification: one sub-order moved to `status`. */
async function notifyStatus(
  ctx: HandlerContext,
  event: { orderId: string; subOrderId: string },
  status: NotifiedStatus,
  copy: readonly [TitleKey, BodyKey] = STATUS_COPY[status],
): Promise<void> {
  const so = await loadSubOrder(ctx.tx, event.subOrderId, event.orderId);
  const buyer = await userRecipient(ctx.tx, so.order.customerId);
  if (!buyer) throw new PermanentError(`customer of order ${event.orderId} not found`);
  const [titleKey, bodyKey] = copy;
  const params = { vendor: so.vendor.displayName, orderCode: formatOrderCode(so.orderId) };
  await notifyUsers(ctx.tx, [buyer], {
    audience: 'CUSTOMER',
    vendorId: so.vendorId,
    linkPath: customerOrderPath(so.orderId),
    data: { event: 'SUB_ORDER_STATUS', orderId: so.orderId, subOrderId: so.id, status },
    render: (t) => ({ title: t(titleKey, params), body: t(bodyKey, params) }),
  });
}

/** In-app consumers (DB only) of the lifecycle events; `createHandlers` fans them out with the rest. */
export const orderLifecycleNotifications = {
  'sub-order.accepted': defineHandler(OUTBOX_EVENT_SCHEMAS['sub-order.accepted'], (event, ctx) =>
    notifyStatus(ctx, event, 'PROCESSING'),
  ),
  'sub-order.shipped': defineHandler(OUTBOX_EVENT_SCHEMAS['sub-order.shipped'], (event, ctx) =>
    notifyStatus(ctx, event, 'SHIPPED'),
  ),
  'sub-order.delivered': defineHandler(OUTBOX_EVENT_SCHEMAS['sub-order.delivered'], (event, ctx) =>
    notifyStatus(
      ctx,
      event,
      'DELIVERED',
      event.source === 'SYSTEM' ? AUTO_DELIVERED_COPY : STATUS_COPY.DELIVERED,
    ),
  ),
  'sub-order.completed': defineHandler(OUTBOX_EVENT_SCHEMAS['sub-order.completed'], (event, ctx) =>
    notifyStatus(ctx, event, 'COMPLETED'),
  ),

  /**
   * `order.paid`: the buyer gets one ORDER_PAID notification; every member (owner + staff) of each
   * shop in the order gets NEW_ORDER for its sub-order, with the accept deadline (G5) while it is
   * still PAID. Every paid sub-order is notified, even one that already moved on (accepted, rejected,
   * SLA-refunded) before a delayed event ran, so a shop never sees a refund without the order.
   */
  'order.paid': defineHandler(OUTBOX_EVENT_SCHEMAS['order.paid'], async (event, ctx) => {
    const order = await ctx.tx.order.findUnique({
      where: { id: event.orderId },
      select: { id: true, customerId: true },
    });
    if (!order || order.customerId !== event.customerId) {
      throw new PermanentError(`order ${event.orderId} not found`);
    }
    const orderCode = formatOrderCode(order.id);
    const buyer = await userRecipient(ctx.tx, order.customerId);
    if (buyer) {
      await notifyUsers(ctx.tx, [buyer], {
        audience: 'CUSTOMER',
        vendorId: null,
        linkPath: customerOrderPath(order.id),
        data: { event: 'ORDER_PAID', orderId: order.id },
        render: (t) => ({
          title: t('orderLifecycle.notification.orderPaidTitle'),
          body: t('orderLifecycle.notification.orderPaidBody', { orderCode }),
        }),
      });
    }
    const sla = await slaSettings(ctx.tx);
    const subOrders = await ctx.tx.subOrder.findMany({
      where: { orderId: order.id, paidAt: { not: null } },
      orderBy: { id: 'asc' },
      select: SUB_ORDER_SELECT,
    });
    for (const so of subOrders) {
      const deadline = acceptDeadline(so, sla);
      const amount = paidOf(so);
      await notifyUsers(ctx.tx, await vendorMembers(ctx.tx, so.vendorId), {
        audience: 'VENDOR',
        vendorId: so.vendorId,
        linkPath: vendorOrderPath(so.id),
        data: { event: 'NEW_ORDER', orderId: order.id, subOrderId: so.id },
        render: (t, locale) => ({
          title: t('orderLifecycle.notification.vendorNewOrderTitle', { orderCode }),
          body: deadline
            ? t('orderLifecycle.notification.vendorNewOrderBody', {
                amount: formatMoney(amount, locale),
                deadline: formatDateTime(deadline.toISOString(), locale),
              })
            : t('orderLifecycle.notification.vendorNewOrderBodyNoDeadline', {
                amount: formatMoney(amount, locale),
              }),
        }),
      });
    }
  }),

  /**
   * `sub-order.refunded` (reject / cancel / SLA / admin refund): the buyer gets the refund notice
   * (+ reason) and every member of the shop gets SUB_ORDER_REFUNDED.
   */
  'sub-order.refunded': defineHandler(
    OUTBOX_EVENT_SCHEMAS['sub-order.refunded'],
    async (event, ctx) => {
      const so = await loadSubOrder(ctx.tx, event.subOrderId, event.orderId);
      if (so.vendorId !== event.vendorId || so.order.customerId !== event.customerId) {
        throw new PermanentError(`sub-order ${event.subOrderId} not found`);
      }
      const orderCode = formatOrderCode(so.orderId);
      const amount = paidOf(so);
      const reason = so.refundReason;
      const data = {
        event: 'SUB_ORDER_REFUNDED' as const,
        orderId: so.orderId,
        subOrderId: so.id,
        status: 'REFUNDED' as const,
        ...(reason !== null ? { reason } : {}),
      };
      const buyer = await userRecipient(ctx.tx, so.order.customerId);
      if (buyer) {
        await notifyUsers(ctx.tx, [buyer], {
          audience: 'CUSTOMER',
          vendorId: so.vendorId,
          linkPath: customerOrderPath(so.orderId),
          data: { ...data, event: 'SUB_ORDER_STATUS' },
          render: (t, locale) => ({
            title: t('orderLifecycle.notification.refundedTitle'),
            body: [
              Money.isZero(amount)
                ? t('orderLifecycle.notification.refundedBodyFree', {
                    vendor: so.vendor.displayName,
                    orderCode,
                  })
                : t('orderLifecycle.notification.refundedBody', {
                    vendor: so.vendor.displayName,
                    orderCode,
                    amount: formatMoney(amount, locale),
                  }),
              ...(reason !== null
                ? [
                    t('orderLifecycle.notification.reason', {
                      reason: t(REFUND_REASON_KEYS[reason]),
                    }),
                  ]
                : []),
            ].join(' '),
          }),
        });
      }
      await notifyUsers(ctx.tx, await vendorMembers(ctx.tx, so.vendorId), {
        audience: 'VENDOR',
        vendorId: so.vendorId,
        linkPath: vendorOrderPath(so.id),
        data,
        render: (t) => ({
          title: t('orderLifecycle.notification.vendorRefundedTitle', { orderCode }),
          body: [
            t('orderLifecycle.notification.vendorRefundedBody', { orderCode }),
            ...(reason !== null
              ? [t('orderLifecycle.notification.reason', { reason: t(REFUND_REASON_KEYS[reason]) })]
              : []),
          ].join(' '),
        }),
      });
    },
  ),
} satisfies Record<string, OutboxHandler>;

/** Sends to a user's stored email in their locale; no email (Facebook-only) → skipped. */
async function mailUser(
  deps: OrderLifecycleDeps,
  ctx: HandlerContext,
  user: { id: string; email: string | null },
  content: EmailContent,
): Promise<void> {
  if (!user.email) {
    ctx.log.info({ userId: user.id }, 'recipient has no email address; email skipped');
    return;
  }
  await deps.mailer.send({ to: user.email, ...content });
  ctx.log.info({ userId: user.id }, 'email sent');
}

async function buyerWithEmail(tx: Tx, userId: string) {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, name: true, primaryLocale: true },
  });
  if (!user) throw new PermanentError(`email recipient ${userId} not found`);
  return user;
}

/** Email consumers (external side effect: always last in a fan-out). */
export function orderLifecycleEmails(deps: OrderLifecycleDeps) {
  return {
    /**
     * `order.paid` → "new order" email to every member of each shop of the order (G6); every paid
     * sub-order, the accept deadline only while it is still PAID (same rule as the notification).
     */
    'order.paid': defineHandler(OUTBOX_EVENT_SCHEMAS['order.paid'], async (event, ctx) => {
      const sla = await slaSettings(ctx.tx);
      const subOrders = await ctx.tx.subOrder.findMany({
        where: { orderId: event.orderId, paidAt: { not: null } },
        orderBy: { id: 'asc' },
        select: SUB_ORDER_SELECT,
      });
      for (const so of subOrders) {
        const deadline = acceptDeadline(so, sla);
        const url = new URL(vendorOrderPath(so.id), deps.adminOrigin).toString();
        for (const member of await vendorMembers(ctx.tx, so.vendorId)) {
          await mailUser(
            deps,
            ctx,
            member,
            renderVendorNewOrder({
              locale: member.locale,
              name: member.name,
              orderCode: formatOrderCode(so.orderId),
              vendorName: so.vendor.displayName,
              amount: paidOf(so),
              acceptBy: deadline,
              url,
            }),
          );
        }
      }
    }),

    /** `sub-order.refunded` → buyer email: rejected / cancelled / expired / refunded by Elma. */
    'sub-order.refunded': defineHandler(
      OUTBOX_EVENT_SCHEMAS['sub-order.refunded'],
      async (event, ctx) => {
        const so = await loadSubOrder(ctx.tx, event.subOrderId, event.orderId);
        const user = await buyerWithEmail(ctx.tx, so.order.customerId);
        const locale: AppLocale = fromCoreLocale(user.primaryLocale);
        await mailUser(
          deps,
          ctx,
          user,
          renderSubOrderRefunded({
            locale,
            name: user.name,
            orderId: so.orderId,
            vendorName: so.vendor.displayName,
            reason: so.refundReason,
            note: so.refundNote,
            amount: paidOf(so),
            url: orderUrl(deps.webOrigin, locale, so.orderId),
          }),
        );
      },
    ),

    /** `refund.succeeded` → buyer email with the amount refunded (sub-order or order-level). */
    'refund.succeeded': defineHandler(
      OUTBOX_EVENT_SCHEMAS['refund.succeeded'],
      async (event, ctx) => {
        const refund = await ctx.tx.refund.findUnique({
          where: { id: event.refundId },
          select: {
            status: true,
            amount: true,
            currency: true,
            subOrderId: true,
            payment: { select: { orderId: true, order: { select: { customerId: true } } } },
          },
        });
        if (
          !refund ||
          refund.payment.orderId !== event.orderId ||
          refund.subOrderId !== event.subOrderId
        ) {
          throw new PermanentError(`refund ${event.refundId} not found`);
        }
        if (refund.status !== 'SUCCEEDED') {
          ctx.log.warn({ refundId: event.refundId }, 'refund no longer SUCCEEDED; email skipped');
          return;
        }
        const user = await buyerWithEmail(ctx.tx, refund.payment.order.customerId);
        const locale: AppLocale = fromCoreLocale(user.primaryLocale);
        await mailUser(
          deps,
          ctx,
          user,
          renderRefundSucceeded({
            locale,
            name: user.name,
            orderId: event.orderId,
            amount: toMoney(refund.amount, refund.currency),
            url: orderUrl(deps.webOrigin, locale, event.orderId),
          }),
        );
      },
    ),
  } satisfies Record<string, OutboxHandler>;
}
