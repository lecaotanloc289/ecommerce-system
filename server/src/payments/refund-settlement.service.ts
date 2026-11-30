import { Injectable, Logger } from '@nestjs/common';
import { Money, type PaymentProvider as PaymentProviderId } from '@repo/core';
import { type Prisma, queueRefundSucceeded, toMoney } from '@repo/db';
import type { RefundOutcome } from '@repo/payments';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;

/** A verified provider report about a refund this platform requested (signature already checked). */
export interface RefundResultInput {
  provider: PaymentProviderId;
  /** `Refund.id` the provider echoed back (Stripe `metadata.refundId`). */
  refundId: string;
  providerRefundId: string;
  /** Provider transaction the refund belongs to, if reported (compared with `Payment.providerTxnId`). */
  providerTxnId: string | null;
  outcome: RefundOutcome;
  failureCode: string | null;
  /** Amount the provider reports (compared with `Refund.amount` + `currency`). */
  amount: Money;
}

/**
 * - `succeeded`         — Refund PENDING → SUCCEEDED (+ Payment REFUNDED when nothing of it is left;
 *                         outbox `refund.succeeded` → buyer email)
 * - `failed`            — Refund PENDING → FAILED (an admin retries it)
 * - `pending`           — still in flight at the provider; only `providerRefundId` is recorded
 * - `already-processed` — nothing written: the Refund is no longer PENDING (replay / late event)
 * - `not-found`         — no such refund for this provider
 * - `mismatch`          — the report does not describe that Refund (other payment / amount / id)
 */
export type RefundSettlementOutcome =
  | 'succeeded'
  | 'failed'
  | 'pending'
  | 'already-processed'
  | 'not-found'
  | 'mismatch';

/**
 * Stripe sends `refund.updated`, `charge.refund.updated` (and `refund.failed`) for one change at
 * the same moment, and they queue on the order lock: allow more than Prisma's default 2 s to get
 * a connection. A failure is a 500, which Stripe redelivers.
 */
const TX_OPTIONS = { maxWait: 5_000, timeout: 15_000 } as const;

/**
 * Settles a PENDING `Refund` from a verified provider report (Stripe refund webhook, decision
 * H5), in ONE transaction that locks the order row first — the same first lock as the admin
 * refund / retry, payment confirmation and the worker (`refund.requested` handler,
 * `reconcile-pending-refunds` job), whose outcome rules this mirrors. Idempotent: a replay finds
 * the Refund no longer PENDING and writes nothing. The ledger is never touched (D12: it was
 * written when the refund was created). See server/CLAUDE.md "Refunds".
 */
@Injectable()
export class RefundSettlementService {
  private readonly logger = new Logger(RefundSettlementService.name);

  constructor(private readonly prisma: PrismaService) {}

  apply(input: RefundResultInput): Promise<RefundSettlementOutcome> {
    return this.prisma.client.$transaction((tx) => this.applyInTx(tx, input), TX_OPTIONS);
  }

  private async applyInTx(tx: Tx, input: RefundResultInput): Promise<RefundSettlementOutcome> {
    const ref = await tx.refund.findUnique({
      where: { id: input.refundId },
      select: { payment: { select: { orderId: true, provider: true } } },
    });
    if (!ref || ref.payment.provider !== input.provider) return 'not-found';
    const { orderId } = ref.payment;

    // Lock the order (first, like every order writer), then re-read the refund under it.
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const refund = await tx.refund.findUniqueOrThrow({
      where: { id: input.refundId },
      select: {
        id: true,
        status: true,
        amount: true,
        currency: true,
        providerRefundId: true,
        subOrderId: true,
        payment: { select: { id: true, amount: true, providerTxnId: true } },
      },
    });

    // Authentic is not enough: the report must be about THIS refund — same provider transaction,
    // amount + currency, and the provider refund id we already hold (if any).
    const expected = toMoney(refund.amount, refund.currency);
    if (
      (input.providerTxnId !== null && input.providerTxnId !== refund.payment.providerTxnId) ||
      input.amount.currency !== expected.currency ||
      !Money.equals(input.amount, expected) ||
      (refund.providerRefundId !== null && refund.providerRefundId !== input.providerRefundId)
    ) {
      this.logger.error(
        `refund ${refund.id}: ${input.provider} report for provider refund ` +
          `${input.providerRefundId} (${input.amount.amount} ${input.amount.currency}) does not ` +
          `match the Refund row (${expected.amount} ${expected.currency}); nothing written`,
      );
      return 'mismatch';
    }

    if (refund.status !== 'PENDING') {
      if (refund.status === 'SUCCEEDED' && input.outcome === 'FAILED') {
        // A refund can fail after the provider reported success (e.g. the bank returns it).
        this.logger.error(
          `refund ${refund.id}: ${input.provider} now reports FAILED (${input.failureCode ?? '-'}) ` +
            'for a refund already SUCCEEDED — reconcile it manually',
        );
      }
      return 'already-processed';
    }

    if (input.outcome === 'PENDING') {
      if (refund.providerRefundId === null) {
        await tx.refund.updateMany({
          where: { id: refund.id, status: 'PENDING' },
          data: { providerRefundId: input.providerRefundId },
        });
      }
      return 'pending';
    }

    const updated = await tx.refund.updateMany({
      where: { id: refund.id, status: 'PENDING' },
      data: { status: input.outcome, providerRefundId: input.providerRefundId },
    });
    if (updated.count !== 1) throw new Error(`refund ${refund.id} changed under the order lock`);

    if (input.outcome === 'FAILED') {
      // Alert: the customer is owed the money (the ledger already moved it to CUSTOMER).
      this.logger.error(
        `refund ${refund.id}: ${input.provider} reports the refund failed ` +
          `(${input.failureCode ?? '-'}); Refund FAILED — retry via POST /v1/platform/refunds/:id/retry`,
      );
      return 'failed';
    }
    await this.markPaymentRefundedIfComplete(tx, refund.payment, orderId);
    await queueRefundSucceeded(tx, { id: refund.id, orderId, subOrderId: refund.subOrderId });
    return 'succeeded';
  }

  /**
   * Payment → REFUNDED only when nothing of it is left: every sub-order of the order is REFUNDED
   * (admin refund) or CANCELLED (late-payment refund), and Σ SUCCEEDED refunds of this payment ≥
   * its amount. Otherwise it stays CONFIRMED (the admin refund endpoint requires a CONFIRMED
   * one). A duplicate payment (it has a SUCCEEDED order-level refund — no sub-order) pays for no
   * sub-order, so only the amount rule applies to it. Mirror of the worker's rule
   * (`workers/jobs/src/handlers/refund-requested.ts`).
   */
  private async markPaymentRefundedIfComplete(
    tx: Tx,
    payment: { id: string; amount: bigint },
    orderId: string,
  ): Promise<void> {
    const orderLevel = await tx.refund.count({
      where: { paymentId: payment.id, subOrderId: null, status: 'SUCCEEDED' },
    });
    const open =
      orderLevel > 0
        ? 0
        : await tx.subOrder.count({
            where: { orderId, status: { notIn: ['REFUNDED', 'CANCELLED'] } },
          });
    if (open > 0) return;
    const refunded = await tx.refund.aggregate({
      where: { paymentId: payment.id, status: 'SUCCEEDED' },
      _sum: { amount: true },
    });
    if ((refunded._sum.amount ?? 0n) < payment.amount) return;
    await tx.payment.updateMany({
      where: { id: payment.id, status: 'CONFIRMED' },
      data: { status: 'REFUNDED' },
    });
  }
}
