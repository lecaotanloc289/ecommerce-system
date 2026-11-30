import {
  acceptReminderLeadHours,
  assertTransition,
  deriveOrderStatus,
  formatOrderCode,
  ORDER_AGGREGATE_TYPE,
  SLA_REFUND_REASON,
  type SubOrderSlaSettings,
  SubOrderDeliveredEventSchema,
} from '@repo/core';
import { prisma, queueZaloStatusMessages, refundSubOrderInTx } from '@repo/db';
import { formatDateTime } from '@repo/i18n';
import { ulid } from 'ulid';
import { lockOrder, subOrderStatuses } from '../domain/orders';
import { notifyUsers, vendorMembers, vendorOrderPath } from '../notifications/order-notifications';
import type { Tx } from '../outbox/handler';
import { forEachCandidate, JOB_TX_OPTIONS, type ItemOutcome, type JobContext } from './run';

interface Candidate {
  id: string;
  orderId: string;
}

/** What is due for a sub-order, read under the order lock with the DB clock. */
interface DueState {
  status: string;
  vendorId: string;
  customerId: string;
  paidAt: Date | null;
  acceptDue: boolean;
  reminderDue: boolean;
  shipDue: boolean;
  deliverDue: boolean;
}

/** The SLA windows (oldest settings row, like every job); missing row → the run fails. */
async function loadSlaSettings(): Promise<SubOrderSlaSettings> {
  const settings = await prisma.platformSettings.findFirst({
    orderBy: { createdAt: 'asc' },
    select: { vendorAcceptHours: true, vendorShipHours: true, autoDeliverDays: true },
  });
  if (!settings) throw new Error('platform settings row missing');
  return settings;
}

/**
 * `enforce-sub-order-sla` (plan 2026-11-30 G5 — orders never get stuck). One transaction per due
 * sub-order, ORDER row locked first (as every order writer), everything re-checked under the lock
 * with the DB clock, so concurrent / repeated runs never act twice:
 *
 * - PAID past `paidAt + vendorAcceptHours` → SYSTEM refund of the whole sub-order through the shared
 *   D12 refund (`refundSubOrderInTx`, reason `SLA_ACCEPT_EXPIRED`, `requestedById` = the buyer).
 * - PAID within `acceptReminderLeadHours` of that deadline, not reminded yet → one "accept soon"
 *   notification to every member of the shop; `acceptReminderSentAt` makes it once-only.
 * - PROCESSING past `acceptedAt + vendorShipHours` → SYSTEM refund (`SLA_SHIP_EXPIRED`).
 * - SHIPPED past `GREATEST(shippedAt, acceptedAt) + autoDeliverDays` → DELIVERED (SYSTEM; mirror of
 *   the API's `transitionSubOrder`), then `auto-complete-sub-orders` completes it after the refund
 *   window. `acceptedAt` is later than `shippedAt` only for rows already SHIPPED at the SLA migration
 *   (backfilled to the deploy time), so that backlog gets a full window instead of a mass delivery.
 *
 * Suspended shops are not exempt: their buyers are refunded (the shop cannot act) and their
 * parcels auto-delivered (still refundable by an admin while DELIVERED).
 */
export async function enforceSubOrderSla(ctx: JobContext) {
  const sla = await loadSlaSettings();
  const leadMinutes = Math.round(acceptReminderLeadHours(sla.vendorAcceptHours) * 60);
  return forEachCandidate<Candidate>(
    ctx,
    (afterId, limit) => prisma.$queryRaw<Candidate[]>`
      SELECT so.id, so.order_id AS "orderId" FROM sub_orders so
      WHERE so.id > ${afterId}
        AND (
          (so.status = 'PAID' AND so.paid_at IS NOT NULL AND (
            so.paid_at + make_interval(hours => ${sla.vendorAcceptHours}::int)
              <= (now() AT TIME ZONE 'UTC')
            OR (so.accept_reminder_sent_at IS NULL
                AND so.paid_at + make_interval(hours => ${sla.vendorAcceptHours}::int)
                    - make_interval(mins => ${leadMinutes}::int)
                  <= (now() AT TIME ZONE 'UTC'))))
          OR (so.status = 'PROCESSING' AND so.accepted_at
              + make_interval(hours => ${sla.vendorShipHours}::int) <= (now() AT TIME ZONE 'UTC'))
          OR (so.status = 'SHIPPED' AND so.shipped_at IS NOT NULL
              AND GREATEST(so.shipped_at, so.accepted_at)
              + make_interval(days => ${sla.autoDeliverDays}::int) <= (now() AT TIME ZONE 'UTC'))
        )
      ORDER BY so.id
      LIMIT ${limit}::int`,
    (so) => prisma.$transaction((tx) => enforceOne(tx, so, sla, leadMinutes, ctx), JOB_TX_OPTIONS),
  );
}

export async function enforceOne(
  tx: Tx,
  ref: Candidate,
  sla: SubOrderSlaSettings,
  leadMinutes: number,
  ctx: Pick<JobContext, 'log'>,
): Promise<ItemOutcome> {
  const order = await lockOrder(tx, ref.orderId);
  if (!order) return 'skipped';
  const [due] = await tx.$queryRaw<DueState[]>`
    SELECT so.status::text AS status, so.vendor_id AS "vendorId", o.customer_id AS "customerId",
           so.paid_at AS "paidAt",
           (so.paid_at + make_interval(hours => ${sla.vendorAcceptHours}::int)
             <= (now() AT TIME ZONE 'UTC')) IS TRUE AS "acceptDue",
           (so.accept_reminder_sent_at IS NULL
             AND so.paid_at + make_interval(hours => ${sla.vendorAcceptHours}::int)
                 - make_interval(mins => ${leadMinutes}::int) <= (now() AT TIME ZONE 'UTC'))
             IS TRUE AS "reminderDue",
           (so.accepted_at + make_interval(hours => ${sla.vendorShipHours}::int)
             <= (now() AT TIME ZONE 'UTC')) IS TRUE AS "shipDue",
           (so.shipped_at IS NOT NULL AND GREATEST(so.shipped_at, so.accepted_at)
             + make_interval(days => ${sla.autoDeliverDays}::int) <= (now() AT TIME ZONE 'UTC'))
             IS TRUE AS "deliverDue"
    FROM sub_orders so JOIN orders o ON o.id = so.order_id
    WHERE so.id = ${ref.id} AND so.order_id = ${ref.orderId}`;
  if (!due) return 'skipped';

  if (due.status === 'PAID' && due.acceptDue)
    return refund(tx, ref, due, 'ACCEPT', order.dbNow, ctx);
  if (due.status === 'PROCESSING' && due.shipDue) {
    return refund(tx, ref, due, 'SHIP', order.dbNow, ctx);
  }
  if (due.status === 'SHIPPED' && due.deliverDue) return autoDeliver(tx, ref, due, order.dbNow);
  if (due.status === 'PAID' && due.reminderDue && due.paidAt !== null) {
    return remind(tx, ref, due, due.paidAt, sla, order.dbNow);
  }
  return 'skipped';
}

async function refund(
  tx: Tx,
  ref: Candidate,
  due: DueState,
  kind: 'ACCEPT' | 'SHIP',
  now: Date,
  ctx: Pick<JobContext, 'log'>,
): Promise<ItemOutcome> {
  const reason = SLA_REFUND_REASON[kind];
  const { refund: row } = await refundSubOrderInTx(tx, {
    subOrderId: ref.id,
    actor: 'SYSTEM',
    // `Refund.requestedById` must be a user: the buyer, as for the late-payment refund (T3.1).
    requestedById: due.customerId,
    reason,
    refundReason: reason,
    refundNote: null,
    now,
    warn: (context, message) => ctx.log.warn(context, message),
  });
  ctx.log.info({ subOrderId: ref.id, refundId: row.id, reason }, 'sub-order refunded: SLA expired');
  return 'done';
}

/** Mirror of the API's `transitionSubOrder(…, { to: 'DELIVERED' }, SYSTEM)`. */
async function autoDeliver(tx: Tx, ref: Candidate, due: DueState, now: Date): Promise<ItemOutcome> {
  assertTransition('SHIPPED', 'DELIVERED', 'SYSTEM');
  const { count } = await tx.subOrder.updateMany({
    where: { id: ref.id, status: 'SHIPPED' },
    data: { status: 'DELIVERED', deliveredAt: now },
  });
  if (count === 0) return 'skipped';
  await queueZaloStatusMessages(tx, [ref.id], 'DELIVERED', now);
  await tx.order.update({
    where: { id: ref.orderId },
    data: { status: deriveOrderStatus(await subOrderStatuses(tx, ref.orderId)) },
  });
  await tx.outboxEvent.create({
    data: {
      id: ulid(),
      aggregateType: ORDER_AGGREGATE_TYPE,
      aggregateId: ref.orderId,
      eventType: 'sub-order.delivered',
      payload: SubOrderDeliveredEventSchema.parse({
        orderId: ref.orderId,
        subOrderId: ref.id,
        customerId: due.customerId,
        source: 'SYSTEM',
      }),
    },
  });
  return 'done';
}

/** The one "accept soon" notice to every member of the shop (G6); never sent twice. */
async function remind(
  tx: Tx,
  ref: Candidate,
  due: DueState,
  paidAt: Date,
  sla: SubOrderSlaSettings,
  now: Date,
): Promise<ItemOutcome> {
  const { count } = await tx.subOrder.updateMany({
    where: { id: ref.id, status: 'PAID', acceptReminderSentAt: null },
    data: { acceptReminderSentAt: now },
  });
  if (count === 0) return 'skipped';
  const deadline = new Date(paidAt.getTime() + sla.vendorAcceptHours * 3_600_000);
  const orderCode = formatOrderCode(ref.orderId);
  await notifyUsers(
    tx,
    await vendorMembers(tx, due.vendorId),
    {
      audience: 'VENDOR',
      vendorId: due.vendorId,
      linkPath: vendorOrderPath(ref.id),
      data: { event: 'ACCEPT_DEADLINE_SOON', orderId: ref.orderId, subOrderId: ref.id },
      render: (t, locale) => ({
        title: t('orderLifecycle.notification.vendorDeadlineSoonTitle', { orderCode }),
        body: t('orderLifecycle.notification.vendorDeadlineSoonBody', {
          orderCode,
          deadline: formatDateTime(deadline.toISOString(), locale),
        }),
      }),
    },
    now,
  );
  return 'done';
}
