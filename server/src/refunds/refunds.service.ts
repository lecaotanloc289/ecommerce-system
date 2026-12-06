import { Injectable, Logger } from '@nestjs/common';
import {
  DomainError,
  ORDER_AGGREGATE_TYPE,
  type Refund,
  type RefundCreate,
  type RefundListItem,
  RefundListItemSchema,
  type RefundListQuery,
  type RefundPage,
  RefundPageSchema,
  type RefundRequestedEvent,
  RefundRequestedEventSchema,
  RefundSchema,
} from '@repo/core';
import { type Prisma, refundSubOrderInTx, toMoney } from '@repo/db';
import { ulid } from 'ulid';
import { type AuditEntry, insertAuditLog, withAuditResult } from '../audit/audit.service';
import { cursorPageArgs, toPage } from '../common/pagination';
import { PrismaService } from '../prisma/prisma.service';

export type Tx = Parameters<Parameters<PrismaService['client']['$transaction']>[0]>[0];

export const REFUND_TX_TIMEOUT_MS = 15_000;

export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

/** `Refund.reason` text of a shop reject / buyer cancel: the code, then the note when there is one. */
export function refundReasonText(reason: string, note: string | undefined): string {
  return note === undefined ? reason : `${reason}: ${note}`;
}

function notRefundable(subOrderId: string, reason: string): DomainError {
  return new DomainError('refund.error.not-refundable', { subOrderId, reason });
}

/** Same 409 for an order-level refund: its target is a (duplicate) payment, not a sub-order. */
export function paymentNotRefundable(paymentId: string, reason: string): DomainError {
  return new DomainError('refund.error.not-refundable', { paymentId, reason });
}

type RefundRow = Prisma.RefundGetPayload<object>;

export function toRefund(row: RefundRow): Refund {
  return RefundSchema.parse({
    id: row.id,
    subOrderId: row.subOrderId,
    paymentId: row.paymentId,
    amount: toMoney(row.amount, row.currency),
    status: row.status,
    reason: row.reason,
    providerRefundId: row.providerRefundId,
    requestedById: row.requestedById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

/**
 * Admin-initiated refunds (roadmap D12): always the WHOLE sub-order (`paid_i`, D7). The API does
 * the bookkeeping in one transaction; the provider refund runs in the worker (`refund.requested`).
 */
@Injectable()
export class RefundsService {
  private readonly logger = new Logger(RefundsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** `audit` = the request's `@PendingAudit()` entry, written in the same transaction. */
  async refundSubOrder(
    adminId: string,
    subOrderId: string,
    input: RefundCreate,
    audit: AuditEntry,
  ): Promise<Refund> {
    try {
      const refund = await this.prisma.client.$transaction(
        async (tx) => {
          const created = await this.refundInTx(tx, adminId, subOrderId, input.reason);
          await insertAuditLog(tx, withAuditResult(audit, { refundId: created.id }));
          return created;
        },
        { timeout: REFUND_TX_TIMEOUT_MS },
      );
      this.logger.log({ refundId: refund.id, subOrderId, adminId }, 'sub-order refunded');
      return refund;
    } catch (error) {
      // Backstop: the partial unique index `refunds_sub_order_id_active_key` (one non-FAILED
      // refund per sub-order) — only reachable if a writer skipped the order-row lock.
      if (isUniqueViolation(error)) throw notRefundable(subOrderId, 'refund-exists');
      throw error;
    }
  }

  /**
   * The shared whole-sub-order refund (`@repo/db` `refundSubOrderInTx`, actor PLATFORM — also
   * used by the shop's reject, the buyer's cancel and the SLA job): order + sub-order locks,
   * self-refund 403, refundable iff PAID..DELIVERED with no payout / active refund and a
   * CONFIRMED sale payment, Refund row, sub-order REFUNDED, stock back before SHIPPED, ledger
   * `PLATFORM_ESCROW → CUSTOMER`, order status, outbox `refund.requested` + `sub-order.refunded`.
   */
  private async refundInTx(
    tx: Tx,
    adminId: string,
    subOrderId: string,
    reason: string,
  ): Promise<Refund> {
    const { refund } = await refundSubOrderInTx(tx, {
      subOrderId,
      actor: 'PLATFORM',
      requestedById: adminId,
      reason,
      refundReason: null,
      refundNote: null,
      now: new Date(),
      warn: (context, message) => this.logger.warn(context, message),
    });
    return toRefund(refund);
  }

  /**
   * `POST /v1/platform/refunds/:id/retry` — the recovery path for a provider refund that FAILED.
   * The bookkeeping (sub-order REFUNDED, stock, ledger `PLATFORM_ESCROW → CUSTOMER`) was done by
   * the original refund and stays as is; this only asks the provider again through a NEW PENDING
   * Refund row (new id = new provider idempotency id) + `refund.requested`. Never touches the ledger.
   */
  async retryRefund(adminId: string, refundId: string, audit: AuditEntry): Promise<Refund> {
    try {
      const refund = await this.prisma.client.$transaction(
        async (tx) => {
          const created = await this.retryInTx(tx, adminId, refundId);
          await insertAuditLog(tx, withAuditResult(audit, { refundId: created.id }));
          return created;
        },
        { timeout: REFUND_TX_TIMEOUT_MS },
      );
      this.logger.log({ refundId: refund.id, retryOf: refundId, adminId }, 'refund retried');
      return refund;
    } catch (error) {
      // Backstop: `refunds_sub_order_id_active_key` (one non-FAILED refund per sub-order) /
      // `refunds_order_level_payment_id_active_key` (one per duplicate payment).
      if (isUniqueViolation(error)) {
        const failed = await this.prisma.client.refund.findUnique({
          where: { id: refundId },
          select: { subOrderId: true, paymentId: true },
        });
        if (failed && failed.subOrderId === null) {
          throw paymentNotRefundable(failed.paymentId, 'duplicate-refund-exists');
        }
        throw notRefundable(failed?.subOrderId ?? refundId, 'refund-exists');
      }
      throw error;
    }
  }

  /**
   * 1. Lock the ORDER row (same first lock as every order writer), then the refund row.
   * 2. Retryable iff the refund is FAILED, its sub-order is REFUNDED (admin refund) or CANCELLED
   *    in a CANCELLED order (late-payment refund), and the sub-order has no PENDING/SUCCEEDED
   *    refund; Σ non-FAILED refunds of the payment + this amount must stay ≤ the payment.
   * 3. New PENDING Refund (same amount / currency / payment / sub-order, `requestedById` = admin,
   *    reason references the failed one) + outbox `refund.requested`.
   *
   * An order-level refund (duplicate payment, no sub-order) takes `retryOrderLevelInTx` after
   * the same locks.
   */
  private async retryInTx(tx: Tx, adminId: string, refundId: string): Promise<Refund> {
    // The order of a refund: its sub-order's, or — order-level — its own `order_id`.
    const orders = await tx.$queryRaw<{ id: string; customer_id: string; status: string }[]>`
      SELECT o.id, o.customer_id, o.status::text AS status
      FROM refunds r
      LEFT JOIN sub_orders s ON s.id = r.sub_order_id
      JOIN orders o ON o.id = COALESCE(r.order_id, s.order_id)
      WHERE r.id = ${refundId}
      FOR UPDATE OF o`;
    const order = orders[0];
    if (!order) throw new DomainError('common.error.not-found', { id: refundId });
    await tx.$queryRaw`SELECT id FROM refunds WHERE id = ${refundId} FOR UPDATE`;

    if (order.customer_id === adminId) throw new DomainError('common.error.forbidden');

    const failed = await tx.refund.findUniqueOrThrow({
      where: { id: refundId },
      include: { subOrder: { select: { status: true } } },
    });
    const { subOrderId, subOrder } = failed;
    if (subOrderId === null || subOrder === null) {
      return this.retryOrderLevelInTx(tx, adminId, order.id, failed);
    }
    if (failed.status !== 'FAILED') throw notRefundable(subOrderId, 'refund-not-failed');
    const lateRefund = order.status === 'CANCELLED' && subOrder.status === 'CANCELLED';
    if (subOrder.status !== 'REFUNDED' && !lateRefund) {
      throw notRefundable(subOrderId, 'status');
    }

    const active = await tx.refund.findFirst({
      where: { subOrderId, status: { in: ['PENDING', 'SUCCEEDED'] } },
      select: { id: true },
    });
    if (active) throw notRefundable(subOrderId, 'refund-exists');

    const payment = await tx.payment.findUniqueOrThrow({ where: { id: failed.paymentId } });
    const refunded = await tx.refund.aggregate({
      where: { paymentId: payment.id, status: { in: ['PENDING', 'SUCCEEDED'] } },
      _sum: { amount: true },
    });
    if ((refunded._sum.amount ?? 0n) + failed.amount > payment.amount) {
      throw new DomainError('common.error.internal', { reason: 'refunds exceed payment' });
    }

    const row = await tx.refund.create({
      data: {
        id: ulid(),
        subOrderId,
        paymentId: failed.paymentId,
        amount: failed.amount,
        currency: failed.currency,
        status: 'PENDING',
        reason: `retry of refund ${failed.id}`,
        requestedById: adminId,
      },
    });

    const payload: RefundRequestedEvent = RefundRequestedEventSchema.parse({
      refundId: row.id,
      orderId: order.id,
      subOrderId,
    });
    await tx.outboxEvent.create({
      data: {
        id: ulid(),
        aggregateType: ORDER_AGGREGATE_TYPE,
        aggregateId: order.id,
        eventType: 'refund.requested',
        payload,
      },
    });

    return toRefund(row);
  }

  /**
   * Retry of a FAILED order-level refund (duplicate payment, T8.4), under the order + refund
   * locks of `retryInTx`. Retryable iff the refund is FAILED, its payment is still CONFIRMED and
   * has no PENDING/SUCCEEDED order-level refund. As for a sub-order: a NEW PENDING row +
   * `refund.requested`; the ledger already moved the money to `CUSTOMER` and is not touched.
   */
  private async retryOrderLevelInTx(
    tx: Tx,
    adminId: string,
    orderId: string,
    failed: RefundRow,
  ): Promise<Refund> {
    const { paymentId } = failed;
    if (failed.status !== 'FAILED') throw paymentNotRefundable(paymentId, 'refund-not-failed');

    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (payment.status !== 'CONFIRMED') {
      throw paymentNotRefundable(paymentId, 'payment-not-confirmed');
    }
    // The refund is the whole payment, so any other non-FAILED refund of it would over-refund.
    const active = await tx.refund.findFirst({
      where: { paymentId, status: { in: ['PENDING', 'SUCCEEDED'] } },
      select: { id: true },
    });
    if (active) throw paymentNotRefundable(paymentId, 'duplicate-refund-exists');
    if (failed.amount > payment.amount) {
      throw new DomainError('common.error.internal', { reason: 'refunds exceed payment' });
    }

    const row = await tx.refund.create({
      data: {
        id: ulid(),
        orderId,
        paymentId,
        amount: failed.amount,
        currency: failed.currency,
        status: 'PENDING',
        reason: `retry of refund ${failed.id}`,
        requestedById: adminId,
      },
    });
    const payload: RefundRequestedEvent = RefundRequestedEventSchema.parse({
      refundId: row.id,
      orderId,
      subOrderId: null,
    });
    await tx.outboxEvent.create({
      data: {
        id: ulid(),
        aggregateType: ORDER_AGGREGATE_TYPE,
        aggregateId: orderId,
        eventType: 'refund.requested',
        payload,
      },
    });
    return toRefund(row);
  }

  async list(query: RefundListQuery): Promise<RefundPage> {
    const args = cursorPageArgs(query);
    const rows = await this.prisma.client.refund.findMany({
      ...args,
      where: { ...(query.status && { status: query.status }), ...args.where },
      include: { subOrder: { select: { orderId: true, vendorId: true } } },
    });
    const page = toPage(rows, query);
    return RefundPageSchema.parse({
      items: page.items.map(
        (r): RefundListItem =>
          RefundListItemSchema.parse({
            ...toRefund(r),
            // Exactly one of the two is set (CHECK `refunds_target_check`).
            orderId: r.subOrder?.orderId ?? r.orderId,
            vendorId: r.subOrder?.vendorId ?? null,
          }),
      ),
      nextCursor: page.nextCursor,
    });
  }
}
