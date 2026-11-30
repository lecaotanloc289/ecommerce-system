import type { LiveOutboxEventType, OutboxEventType } from '@repo/core';
import type { OutboxHandler } from '../outbox/handler';
import { crmHandlers, crmSubOrderDelivered, fanOut } from './crm';
import { liveSessionHandlers, type LiveDeps } from './live-session';
import { emailHandlers, type EmailDeps } from './notifications';
import { orderLifecycleEmails, orderLifecycleNotifications } from './order-lifecycle';
import { paymentRequestedHandler, type PaymentRequestedDeps } from './payment-requested';
import { refundRequestedHandler, type RefundRequestedDeps } from './refund-requested';
import { withdrawalNotifications } from './withdrawal-notifications';

export type HandlerDeps = EmailDeps & PaymentRequestedDeps & RefundRequestedDeps & LiveDeps;

/**
 * The dispatcher's handler table — and the single source of the event types it claims: a type
 * without an entry here is never touched (its rows wait for the handler; see CLAUDE.md "Adding a
 * handler"). Keys must be `OUTBOX_EVENT_SCHEMAS` types or core's live `LIVE_OUTBOX_EVENT_TYPES`
 * (typos are compile errors). One handler per type: several consumers of one type are combined
 * with `fanOut` (DB-only consumers first).
 */
export function createHandlers(
  deps: HandlerDeps,
): Partial<Record<OutboxEventType | LiveOutboxEventType, OutboxHandler>> {
  const email = emailHandlers(deps);
  const crm = crmHandlers();
  const inApp = orderLifecycleNotifications;
  const lifecycleEmail = orderLifecycleEmails(deps);
  return {
    ...email,
    ...crm,
    // Order lifecycle (T11.2, G6): in-app notifications (DB) first, emails last.
    'order.paid': fanOut(inApp['order.paid'], email['order.paid'], lifecycleEmail['order.paid']),
    'sub-order.accepted': inApp['sub-order.accepted'],
    'sub-order.shipped': fanOut(inApp['sub-order.shipped'], email['sub-order.shipped']),
    'sub-order.delivered': fanOut(
      crmSubOrderDelivered,
      inApp['sub-order.delivered'],
      email['sub-order.delivered'],
    ),
    'sub-order.completed': fanOut(crm['sub-order.completed'], inApp['sub-order.completed']),
    'sub-order.refunded': fanOut(inApp['sub-order.refunded'], lifecycleEmail['sub-order.refunded']),
    'refund.succeeded': lifecycleEmail['refund.succeeded'],
    // Withdrawals (T11.1): PAYOUT in-app notification (DB) first, then the owner email.
    'vendor.withdrawal.paid': fanOut(
      withdrawalNotifications['vendor.withdrawal.paid'],
      email['vendor.withdrawal.paid'],
    ),
    'vendor.withdrawal.rejected': fanOut(
      withdrawalNotifications['vendor.withdrawal.rejected'],
      email['vendor.withdrawal.rejected'],
    ),
    'payment.requested': paymentRequestedHandler(deps),
    'refund.requested': refundRequestedHandler(deps),
    ...(deps.live ? liveSessionHandlers(deps.live) : {}),
  } satisfies Partial<Record<OutboxEventType | LiveOutboxEventType, OutboxHandler>>;
}
