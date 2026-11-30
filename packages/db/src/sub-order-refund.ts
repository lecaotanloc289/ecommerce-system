import {
  canTransition,
  deriveOrderStatus,
  DomainError,
  Money,
  ORDER_AGGREGATE_TYPE,
  refundAmount,
  refundPostings,
  RefundRequestedEventSchema,
  RefundSucceededEventSchema,
  type SubOrderActor,
  SubOrderRefundedEventSchema,
  type SubOrderRefundReason,
} from '@repo/core';
import type { Prisma, SubOrderStatus } from '@prisma/client';
import { ulid } from 'ulid';
import { assertZeroSum } from './ledger.js';
import { toDbAmount, toMoney } from './money.js';
import { queueZaloStatusMessages } from './zalo-queue.js';

// The ONE whole-sub-order refund (roadmap D12), shared by every way a paid sub-order is given
// back: the admin refund (`server/src/refunds`, PLATFORM), the shop's reject (VENDOR), the buyer's
// cancel (CUSTOMER) — both plan 2026-11-30 G5 — and the SLA job in `@workers/jobs` (SYSTEM). It
// lives here because the worker cannot import `server/`. Contract in server CLAUDE.md "Refunds".

type Tx = Prisma.TransactionClient;

/** Goods are still with the vendor → the stock comes back. From SHIPPED on it may never return. */
const STOCK_RETURNED: readonly SubOrderStatus[] = ['PAID', 'PROCESSING'];

export type RefundRow = Prisma.RefundGetPayload<object>;

export interface SubOrderRefundInput {
  subOrderId: string;
  /** Who refunds; the state machine decides which statuses each actor may refund from. */
  actor: Extract<SubOrderActor, 'PLATFORM' | 'VENDOR' | 'CUSTOMER' | 'SYSTEM'>;
  /** `Refund.requestedById`: the admin / shop member / buyer; the buyer for a SYSTEM refund. */
  requestedById: string;
  /** `Refund.reason` (free text shown in the console). */
  reason: string;
  /** Fixed code stored on the sub-order (null for an admin refund). */
  refundReason: SubOrderRefundReason | null;
  refundNote: string | null;
  /** Clock for the Zalo message rows (the worker passes the DB clock read under the order lock). */
  now: Date;
  /** Sink for the "no CONFIRMED payment equals the order total" warning. */
  warn?: (context: Record<string, unknown>, message: string) => void;
}

export interface SubOrderRefundResult {
  refund: RefundRow;
  orderId: string;
  customerId: string;
  vendorId: string;
  /** Status the sub-order was refunded from. */
  from: SubOrderStatus;
}

function notRefundable(subOrderId: string, reason: string): DomainError {
  return new DomainError('refund.error.not-refundable', { subOrderId, reason });
}

/**
 * Refunds one whole sub-order inside the caller's transaction. Callers resolve and scope the
 * sub-order first (vendor from the JWT, the buyer's own order); this re-checks everything under
 * the locks:
 *
 * 1. Lock the ORDER row (`FOR UPDATE OF o` — first lock of every order writer), then the
 *    sub-order row. Unknown → 404 `sub-order.error.not-found`.
 * 2. PLATFORM: the admin may not refund their own purchase (403). VENDOR: the shop must still be
 *    ACTIVE (`FOR SHARE`, 403 `vendor.error.suspended` / `vendor.error.not-active`).
 * 3. State machine `canTransition(status, REFUNDED, actor)` — else 409: PLATFORM keeps
 *    `refund.error.not-refundable {reason: 'status'}`, the others get
 *    `order.error.invalid-status-transition {from, to}`.
 * 4. `payoutReleasedAt IS NULL`, a CONFIRMED sale payment, no PENDING/SUCCEEDED refund — else
 *    409 `refund.error.not-refundable` (`payout-released` / `no-confirmed-payment` / `refund-exists`).
 * 5. Refund row (amount = paid_i; PENDING, or SUCCEEDED at once when paid_i = 0); Σ non-FAILED
 *    refunds of the payment must stay ≤ the payment (else 500).
 * 6. Sub-order → REFUNDED + `refundReason` / `refundNote` (`WHERE status = <current>`); Zalo
 *    ORDER_REFUNDED; stock back when it was PAID / PROCESSING.
 * 7. Ledger group `PLATFORM_ESCROW −paid_i`, `CUSTOMER +paid_i` (`REFUND`, zero-sum; skipped for 0).
 * 8. `orders.status` re-derived; outbox `refund.requested` (when PENDING) + `sub-order.refunded`.
 *
 * P2002 on `refunds_sub_order_id_active_key` escapes to the caller (backstop → `refund-exists`).
 */
export async function refundSubOrderInTx(
  tx: Tx,
  input: SubOrderRefundInput,
): Promise<SubOrderRefundResult> {
  const { subOrderId, actor } = input;
  const orders = await tx.$queryRaw<{ id: string; customer_id: string }[]>`
    SELECT o.id, o.customer_id
    FROM orders o JOIN sub_orders s ON s.order_id = o.id
    WHERE s.id = ${subOrderId}
    FOR UPDATE OF o`;
  const order = orders[0];
  if (!order) throw new DomainError('sub-order.error.not-found');
  await tx.$queryRaw`SELECT id FROM sub_orders WHERE id = ${subOrderId} FOR UPDATE`;

  // Staff are also customers: nobody refunds their own purchase.
  if (actor === 'PLATFORM' && order.customer_id === input.requestedById) {
    throw new DomainError('common.error.forbidden');
  }

  const subOrder = await tx.subOrder.findUniqueOrThrow({
    where: { id: subOrderId },
    include: { items: { select: { variantId: true, quantity: true } } },
  });

  if (actor === 'VENDOR') {
    // The JWT may be stale: a suspended shop cannot act (same rule as `assertVendorActive`).
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM vendors WHERE id = ${subOrder.vendorId} FOR SHARE`;
    const status = rows[0]?.status;
    if (status === 'SUSPENDED') throw new DomainError('vendor.error.suspended');
    if (status !== 'ACTIVE') throw new DomainError('vendor.error.not-active');
  }

  if (!canTransition(subOrder.status, 'REFUNDED', actor)) {
    if (actor === 'PLATFORM') throw notRefundable(subOrderId, 'status');
    throw new DomainError('order.error.invalid-status-transition', {
      from: subOrder.status,
      to: 'REFUNDED',
    });
  }
  if (subOrder.payoutReleasedAt !== null) throw notRefundable(subOrderId, 'payout-released');

  const payment = await findSalePayment(tx, order.id, subOrderId, input.warn);
  if (!payment) throw notRefundable(subOrderId, 'no-confirmed-payment');

  const active = await tx.refund.findFirst({
    where: { subOrderId, status: { in: ['PENDING', 'SUCCEEDED'] } },
    select: { id: true },
  });
  if (active) throw notRefundable(subOrderId, 'refund-exists');

  const currency = subOrder.currency;
  if (payment.currency !== currency) {
    throw new DomainError('common.error.internal', { reason: 'payment/sub-order currency' });
  }
  const paid = refundAmount({
    subtotal: toMoney(subOrder.subtotalAmount, currency),
    shipping: toMoney(subOrder.shippingAmount, currency),
    vendorDiscount: toMoney(subOrder.discountAmount, currency),
    platformDiscount: toMoney(subOrder.platformDiscountAmount, currency),
  });

  // Never give back more than the payment captured (sum of its non-FAILED refunds).
  const refunded = await tx.refund.aggregate({
    where: { paymentId: payment.id, status: { in: ['PENDING', 'SUCCEEDED'] } },
    _sum: { amount: true },
  });
  if ((refunded._sum.amount ?? 0n) + toDbAmount(paid) > payment.amount) {
    throw new DomainError('common.error.internal', { reason: 'refunds exceed payment' });
  }

  const isFree = Money.isZero(paid);
  const refund = await tx.refund.create({
    data: {
      id: ulid(),
      subOrderId,
      paymentId: payment.id,
      amount: toDbAmount(paid),
      currency,
      // Nothing to send back through the provider for a 0 sub-order.
      status: isFree ? 'SUCCEEDED' : 'PENDING',
      reason: input.reason,
      requestedById: input.requestedById,
    },
  });

  const moved = await tx.subOrder.updateMany({
    where: { id: subOrderId, status: subOrder.status },
    data: { status: 'REFUNDED', refundReason: input.refundReason, refundNote: input.refundNote },
  });
  if (moved.count !== 1) {
    if (actor === 'PLATFORM') throw notRefundable(subOrderId, 'status');
    throw new DomainError('order.error.invalid-status-transition', {
      from: subOrder.status,
      to: 'REFUNDED',
    });
  }
  await queueZaloStatusMessages(tx, [subOrderId], 'REFUNDED', input.now);

  if (STOCK_RETURNED.includes(subOrder.status)) {
    const qtyByVariant = new Map<string, number>();
    for (const item of subOrder.items) {
      qtyByVariant.set(item.variantId, (qtyByVariant.get(item.variantId) ?? 0) + item.quantity);
    }
    const sorted = [...qtyByVariant].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [variantId, qty] of sorted) {
      await tx.$executeRaw`
        UPDATE product_variants
        SET stock_on_hand = stock_on_hand + ${qty}, updated_at = now()
        WHERE id = ${variantId}`;
    }
  }

  if (!isFree) {
    const txnGroupId = ulid();
    const entries = refundPostings(paid).map((p) => ({
      id: ulid(),
      txnGroupId,
      account: p.account,
      entryType: 'REFUND' as const,
      amount: toDbAmount(p.amount),
      currency,
      orderId: order.id,
      subOrderId,
    }));
    assertZeroSum(entries);
    await tx.ledgerEntry.createMany({ data: entries });
  }

  const statuses = await tx.subOrder.findMany({
    where: { orderId: order.id },
    select: { status: true },
  });
  await tx.order.update({
    where: { id: order.id },
    data: { status: deriveOrderStatus(statuses.map((s) => s.status)) },
  });

  if (!isFree) {
    await tx.outboxEvent.create({
      data: {
        id: ulid(),
        aggregateType: ORDER_AGGREGATE_TYPE,
        aggregateId: order.id,
        eventType: 'refund.requested',
        payload: RefundRequestedEventSchema.parse({
          refundId: refund.id,
          orderId: order.id,
          subOrderId,
        }),
      },
    });
  }
  await tx.outboxEvent.create({
    data: {
      id: ulid(),
      aggregateType: ORDER_AGGREGATE_TYPE,
      aggregateId: order.id,
      eventType: 'sub-order.refunded',
      payload: SubOrderRefundedEventSchema.parse({
        orderId: order.id,
        subOrderId,
        customerId: order.customer_id,
        vendorId: subOrder.vendorId,
      }),
    },
  });

  return {
    refund,
    orderId: order.id,
    customerId: order.customer_id,
    vendorId: subOrder.vendorId,
    from: subOrder.status,
  };
}

/**
 * The CONFIRMED payment that paid for the sale. An order can hold more than one CONFIRMED
 * payment (a duplicate lands in manual review and stays CONFIRMED), so pick, among those whose
 * amount + currency equal the order's grand total, the one **confirmed first**: the first
 * confirmation paid the order, any later one went to manual review. Confirmation time =
 * `updatedAt` — a CONFIRMED row is written only by its confirmation (every other payment update
 * targets PENDING rows, and CONFIRMED → REFUNDED leaves this set). Not `attemptNo`: a late
 * payment of an older attempt is the duplicate. Interim rule until payments record which one
 * the order consumed (needs a migration). No exact match → latest CONFIRMED attempt + warning.
 * `server/src/refunds/duplicate-refunds.service.ts` `findDuplicates` mirrors this pick in SQL
 * (every other CONFIRMED payment is a duplicate) — change both together.
 */
export async function findSalePayment(
  tx: Tx,
  orderId: string,
  subOrderId: string,
  warn?: SubOrderRefundInput['warn'],
) {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { grandTotalAmount: true, currency: true },
  });
  const confirmed = await tx.payment.findMany({
    where: { orderId, status: 'CONFIRMED' },
    orderBy: [{ updatedAt: 'asc' }, { attemptNo: 'asc' }],
  });
  const exact = confirmed.find(
    (p) => p.amount === order.grandTotalAmount && p.currency === order.currency,
  );
  if (exact) return exact;
  const latest = confirmed.reduce<(typeof confirmed)[number] | null>(
    (best, p) => (best === null || p.attemptNo > best.attemptNo ? p : best),
    null,
  );
  if (latest && warn) {
    warn(
      { orderId, subOrderId, paymentId: latest.id, confirmed: confirmed.length },
      'no CONFIRMED payment equals the order total; refunding against the latest attempt',
    );
  }
  return latest;
}

/**
 * Outbox `refund.succeeded` (buyer email) — call in the transaction that moves a Refund
 * PENDING → SUCCEEDED: the worker's refund handler, `reconcile-pending-refunds` and the API's
 * Stripe refund webhook.
 */
export async function queueRefundSucceeded(
  tx: Tx,
  refund: { id: string; orderId: string; subOrderId: string | null },
): Promise<void> {
  await tx.outboxEvent.create({
    data: {
      id: ulid(),
      aggregateType: ORDER_AGGREGATE_TYPE,
      aggregateId: refund.orderId,
      eventType: 'refund.succeeded',
      payload: RefundSucceededEventSchema.parse({
        refundId: refund.id,
        orderId: refund.orderId,
        subOrderId: refund.subOrderId,
      }),
    },
  });
}
