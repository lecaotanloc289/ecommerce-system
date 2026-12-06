import { Injectable, Logger } from '@nestjs/common';
import {
  CurrencySchema,
  DomainError,
  type DuplicatePaymentListQuery,
  type DuplicatePaymentPage,
  DuplicatePaymentPageSchema,
  ORDER_AGGREGATE_TYPE,
  type Refund,
  type RefundCreate,
  type RefundRequestedEvent,
  RefundRequestedEventSchema,
  refundPostings,
} from '@repo/core';
import { assertZeroSum, toDbAmount, toMoney } from '@repo/db';
import { ulid } from 'ulid';
import { type AuditEntry, insertAuditLog, withAuditResult } from '../audit/audit.service';
import { toPage } from '../common/pagination';
import { PrismaService } from '../prisma/prisma.service';
import {
  isUniqueViolation,
  paymentNotRefundable,
  REFUND_TX_TIMEOUT_MS,
  toRefund,
  type Tx,
} from './refunds.service';

interface DuplicateRow {
  id: string;
  order_id: string;
  attempt_no: number;
  provider: string;
  amount: bigint;
  currency: string;
  provider_txn_id: string | null;
  updated_at: Date;
}

interface DuplicateFilter {
  /** Only this payment (the refund check), or null for the list. */
  paymentId: string | null;
  /** List cursor: payments older than this id, or null for the first page. */
  cursor: string | null;
  take: number;
}

/**
 * Order-level refunds of duplicate payments (plan 2026-11-26 T8.4 / H6). A second payment
 * confirmed for an order that is already paid (or cancelled and already refunded) goes to
 * "manual review": it stays CONFIRMED and its money sits in the order's escrow under an
 * order-level `ESCROW_IN` group (`subOrderId` null) — server CLAUDE.md "Payments". This service
 * lists those payments and gives one back: an order-level `Refund` (no sub-order), the mirror
 * ledger group and `refund.requested` for the worker. Sub-orders, stock and the order status are
 * never touched.
 */
@Injectable()
export class DuplicateRefundsService {
  private readonly logger = new Logger(DuplicateRefundsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list(query: DuplicatePaymentListQuery): Promise<DuplicatePaymentPage> {
    const rows = await this.findDuplicates(this.prisma.client, {
      paymentId: null,
      cursor: query.cursor ?? null,
      take: query.limit + 1,
    });
    const page = toPage(rows, query);
    return DuplicatePaymentPageSchema.parse({
      items: page.items.map((p) => ({
        id: p.id,
        orderId: p.order_id,
        attemptNo: p.attempt_no,
        provider: p.provider,
        amount: toMoney(p.amount, CurrencySchema.parse(p.currency)),
        providerTxnId: p.provider_txn_id,
        // A CONFIRMED row is written only by its confirmation, so this is the confirmation time.
        confirmedAt: p.updated_at.toISOString(),
      })),
      nextCursor: page.nextCursor,
    });
  }

  /** `audit` = the request's `@PendingAudit()` entry, written in the same transaction. */
  async refundDuplicate(
    adminId: string,
    paymentId: string,
    input: RefundCreate,
    audit: AuditEntry,
  ): Promise<Refund> {
    try {
      const refund = await this.prisma.client.$transaction(
        async (tx) => {
          const created = await this.refundInTx(tx, adminId, paymentId, input.reason);
          await insertAuditLog(tx, withAuditResult(audit, { refundId: created.id }));
          return created;
        },
        { timeout: REFUND_TX_TIMEOUT_MS },
      );
      this.logger.log({ refundId: refund.id, paymentId, adminId }, 'duplicate payment refunded');
      return refund;
    } catch (error) {
      // Backstop: the partial unique index `refunds_order_level_payment_id_active_key` (one
      // non-FAILED order-level refund per payment) — only reachable without the order-row lock.
      if (isUniqueViolation(error))
        throw paymentNotRefundable(paymentId, 'duplicate-refund-exists');
      throw error;
    }
  }

  /**
   * 1. Lock the ORDER row (`FOR UPDATE`) — same first lock as payment confirmation, cancel and
   *    the sub-order refund — then the payment row, as the confirmation does.
   * 2. Refundable iff the payment is CONFIRMED, has no order-level refund yet (a FAILED one is
   *    retried through `POST /platform/refunds/:id/retry`, which never re-posts the ledger) and
   *    is a duplicate (`findDuplicates`: not the sale payment, money held in escrow).
   * 3. Refund row: the WHOLE payment, `orderId` set, no sub-order, PENDING.
   * 4. Ledger group `PLATFORM_ESCROW −x`, `CUSTOMER +x` (`REFUND`, `subOrderId` null) — the
   *    mirror of the order-level escrow-IN group written by the confirmation.
   * 5. Outbox `refund.requested {refundId, orderId, subOrderId: null}`.
   */
  private async refundInTx(
    tx: Tx,
    adminId: string,
    paymentId: string,
    reason: string,
  ): Promise<Refund> {
    const orders = await tx.$queryRaw<{ id: string; customer_id: string }[]>`
      SELECT o.id, o.customer_id
      FROM orders o JOIN payments p ON p.order_id = o.id
      WHERE p.id = ${paymentId}
      FOR UPDATE OF o`;
    const order = orders[0];
    if (!order) throw new DomainError('common.error.not-found', { id: paymentId });
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`;

    // Staff are also customers: nobody refunds their own payment.
    if (order.customer_id === adminId) throw new DomainError('common.error.forbidden');

    const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    if (payment.status !== 'CONFIRMED') {
      throw paymentNotRefundable(paymentId, 'payment-not-confirmed');
    }
    const existing = await tx.refund.findFirst({
      where: { paymentId, subOrderId: null },
      select: { id: true },
    });
    if (existing) throw paymentNotRefundable(paymentId, 'duplicate-refund-exists');

    const duplicates = await this.findDuplicates(tx, { paymentId, cursor: null, take: 1 });
    if (duplicates.length === 0) throw paymentNotRefundable(paymentId, 'not-duplicate');

    const amount = toMoney(payment.amount, payment.currency);
    const row = await tx.refund.create({
      data: {
        id: ulid(),
        orderId: order.id,
        paymentId,
        amount: payment.amount,
        currency: payment.currency,
        status: 'PENDING',
        reason,
        requestedById: adminId,
      },
    });

    const txnGroupId = ulid();
    const entries = refundPostings(amount).map((p) => ({
      id: ulid(),
      txnGroupId,
      account: p.account,
      entryType: 'REFUND' as const,
      amount: toDbAmount(p.amount),
      currency: payment.currency,
      orderId: order.id,
    }));
    assertZeroSum(entries);
    await tx.ledgerEntry.createMany({ data: entries });

    const payload: RefundRequestedEvent = RefundRequestedEventSchema.parse({
      refundId: row.id,
      orderId: order.id,
      subOrderId: null,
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
   * Duplicate payments that still wait for a refund, newest first — the one definition shared by
   * the console list and the refund check. A payment qualifies iff
   *
   * - it is CONFIRMED, of a positive amount, and no refund (of any status) was ever written
   *   against it: a sub-order refund marks the sale payment, an order-level one means it was
   *   already handled (retry a FAILED one instead);
   * - the order's escrow holds at least its amount that belongs to no sub-order (`held`: Σ
   *   `PLATFORM_ESCROW` entries with `sub_order_id IS NULL` — +x per manual-review payment, −x per
   *   order-level refund), so the books can never give back more than was set aside. The join
   *   starts from those rare ledger rows, not from every CONFIRMED payment;
   * - it is not the sale payment: another payment of the order served the sub-order refunds
   *   (that one is the sale payment, even once REFUNDED), or it differs from the pick of
   *   `@repo/db` `findSalePayment` — among CONFIRMED payments, the first-confirmed one equal to
   *   the order total, else the latest attempt. Keep that ORDER BY in step with `findSalePayment`.
   *
   * An unallocated payment that is the order's only confirmed one (an inconsistent order) is
   * therefore not listed: it stays a manual case.
   */
  private findDuplicates(
    db: Pick<Tx, '$queryRaw'>,
    { paymentId, cursor, take }: DuplicateFilter,
  ): Promise<DuplicateRow[]> {
    return db.$queryRaw<DuplicateRow[]>`
      SELECT p.id, p.order_id, p.attempt_no, p.provider::text AS provider, p.amount,
             p.currency::text AS currency, p.provider_txn_id, p.updated_at
      FROM payments p
      JOIN orders o ON o.id = p.order_id
      JOIN (
        SELECT l.order_id, l.currency, SUM(l.amount) AS amount
        FROM ledger_entries l
        WHERE l.sub_order_id IS NULL AND l.order_id IS NOT NULL AND l.account = 'PLATFORM_ESCROW'
        GROUP BY l.order_id, l.currency
      ) held ON held.order_id = p.order_id AND held.currency = p.currency
            AND held.amount >= p.amount
      WHERE p.status = 'CONFIRMED'
        AND p.amount > 0
        AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id)
        AND (
          EXISTS (
            SELECT 1 FROM refunds r JOIN payments q ON q.id = r.payment_id
            WHERE q.order_id = p.order_id AND r.sub_order_id IS NOT NULL
          )
          OR p.id <> (
            SELECT q.id FROM payments q
            WHERE q.order_id = p.order_id AND q.status = 'CONFIRMED'
            ORDER BY (q.amount = o.grand_total_amount AND q.currency = o.currency) DESC,
                     CASE WHEN q.amount = o.grand_total_amount AND q.currency = o.currency
                          THEN q.updated_at END ASC NULLS LAST,
                     CASE WHEN q.amount = o.grand_total_amount AND q.currency = o.currency
                          THEN q.attempt_no ELSE -q.attempt_no END ASC
            LIMIT 1
          )
        )
        AND (${paymentId}::text IS NULL OR p.id = ${paymentId})
        AND (${cursor}::text IS NULL OR p.id < ${cursor})
      ORDER BY p.id DESC
      LIMIT ${take}`;
  }
}
