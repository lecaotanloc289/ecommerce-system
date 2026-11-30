import { DomainError } from '@repo/core';
import { prisma, queueRefundSucceeded, toMoney } from '@repo/db';
import { lockOrder } from '../domain/orders';
import { markPaymentRefundedIfComplete } from '../handlers/refund-requested';
import type { Logger } from '../logger';
import { PERMANENT_PROVIDER_ERRORS } from '../payments/provider-errors';
import type { Providers } from '../payments/providers';
import { forEachCandidate, JOB_TX_OPTIONS, type ItemOutcome, type JobContext } from './run';

export interface ReconcileRefundsConfig {
  /** Configured gateways; a refund of a disabled one is skipped (logged). */
  providers: Providers;
  /** A refund is looked up only once it has been PENDING this long (DB clock). */
  afterMinutes: number;
}

/** `outbox_events.next_attempt_at` of a dead letter (`DEAD_LETTER_AT` in the dispatcher). */
const DEAD_LETTER_SQL = '9999-12-31 00:00:00';

/**
 * `reconcile-pending-refunds` (decision H5): Refund rows still PENDING `afterMinutes` after they
 * were created, whose `refund.requested` event is no longer in the handler's hands (processed, or
 * dead-lettered — a pending / retrying event is left to the handler). Each one is looked up at the
 * provider (`PaymentProvider.lookupRefund`) and settled, one transaction per refund.
 */
export async function reconcilePendingRefunds(ctx: JobContext & ReconcileRefundsConfig) {
  return forEachCandidate<{ id: string }>(
    ctx,
    (afterId, limit) => prisma.$queryRaw<{ id: string }[]>`
      SELECT r.id FROM refunds r
      WHERE r.status = 'PENDING'
        AND r.created_at <= (now() AT TIME ZONE 'UTC')
            - make_interval(mins => ${ctx.afterMinutes}::int)
        AND NOT EXISTS (
          SELECT 1 FROM outbox_events e
          WHERE e.event_type = 'refund.requested'
            AND e.processed_at IS NULL
            AND e.next_attempt_at < ${DEAD_LETTER_SQL}::timestamp
            AND e.payload->>'refundId' = r.id)
        AND r.id > ${afterId}
      ORDER BY r.id
      LIMIT ${limit}::int`,
    (candidate) => reconcileRefund(candidate.id, ctx.providers, ctx.log),
  );
}

/**
 * One refund:
 *
 * 1. Read it (no lock). Not PENDING any more → `skipped`. Provider not configured, or a payment
 *    without `providerTxnId` → `skipped` + log (nothing to ask).
 * 2. `provider.lookupRefund(...)` — outside any transaction, so no row lock is held during the
 *    external call. Transient errors throw (the row is retried on the next run); an error a retry
 *    cannot fix is logged and `skipped`.
 * 3. PENDING → stays PENDING (a newly learned `providerRefundId` is stored, but only from an
 *    `exact` answer — an inexact one may describe a sibling refund). NOT_FOUND → stays
 *    PENDING + `error` log: the provider never got the request (or lost it) — only requeueing the
 *    dead-lettered outbox row, or a human, can tell; this job never guesses FAILED.
 * 4. SUCCEEDED / FAILED → lock the ORDER row first (as every order writer), then:
 *    - a lookup that is not `exact` (VNPay: matched by payment + amount) is applied only when no
 *      other refund of that payment has the same amount — else `skipped` + `error` log;
 *    - SUCCEEDED: Refund SUCCEEDED + `providerRefundId` `WHERE status = 'PENDING'` + outbox
 *      `refund.succeeded` (buyer email), then Payment →
 *      REFUNDED under the same rule as the `refund.requested` handler;
 *    - FAILED: Refund FAILED, `error` log = ops alert; an admin retries it
 *      (`POST /v1/platform/refunds/:id/retry`).
 *    The ledger is never touched (D12: the API moved the money when it created the refund).
 */
export async function reconcileRefund(
  refundId: string,
  providers: Providers,
  parentLog: Logger,
): Promise<ItemOutcome> {
  const refund = await prisma.refund.findUnique({
    where: { id: refundId },
    select: {
      id: true,
      status: true,
      amount: true,
      currency: true,
      providerRefundId: true,
      subOrderId: true,
      payment: {
        select: {
          id: true,
          orderId: true,
          provider: true,
          amount: true,
          providerTxnId: true,
          providerRef: true,
        },
      },
    },
  });
  if (!refund || refund.status !== 'PENDING') return 'skipped';
  const payment = refund.payment;
  const log = parentLog.child({
    refundId: refund.id,
    orderId: payment.orderId,
    paymentId: payment.id,
    provider: payment.provider,
  });

  const provider = providers[payment.provider];
  if (!provider) {
    log.warn('refund still PENDING but its payment provider is not configured; not reconciled');
    return 'skipped';
  }
  if (payment.providerTxnId === null) {
    log.error(
      'refund still PENDING on a payment without a provider transaction; settle it by hand',
    );
    return 'skipped';
  }

  let result;
  try {
    result = await provider.lookupRefund({
      refundId: refund.id,
      providerRefundId: refund.providerRefundId,
      paymentId: payment.id,
      providerTxnId: payment.providerTxnId,
      providerRef: payment.providerRef,
      amount: toMoney(refund.amount, refund.currency),
    });
  } catch (error) {
    if (error instanceof DomainError && PERMANENT_PROVIDER_ERRORS.has(error.code)) {
      log.error({ errorCode: error.code }, 'provider refused the refund lookup; settle it by hand');
      return 'skipped';
    }
    throw error; // payment.error.provider-unavailable and anything unexpected: next run
  }

  if (result.status === 'NOT_FOUND') {
    log.error(
      { failureCode: result.failureCode },
      'provider has no record of this PENDING refund; requeue its refund.requested event or settle it by hand',
    );
    return 'skipped';
  }
  if (result.status === 'PENDING') {
    // Only an `exact` answer names THIS refund. An inexact one (VNPay: payment + amount) may be a
    // sibling's, and a stored id makes the `refund.requested` handler skip the provider call —
    // which would strand a refund whose own request never arrived once its event is requeued.
    if (result.exact && result.providerRefundId !== null && refund.providerRefundId === null) {
      await prisma.refund.updateMany({
        where: { id: refund.id, status: 'PENDING', providerRefundId: null },
        data: { providerRefundId: result.providerRefundId },
      });
    }
    log.info({ failureCode: result.failureCode }, 'refund still pending at the provider');
    return 'skipped';
  }

  const settled = result.status;
  const providerRefundId =
    result.providerRefundId !== null ? { providerRefundId: result.providerRefundId } : {};
  return prisma.$transaction(async (tx) => {
    // First lock of every order writer: sibling refunds (and the admin retry) serialise here.
    if (!(await lockOrder(tx, payment.orderId))) return 'skipped';
    if (!result.exact) {
      const sameAmount = await tx.refund.count({
        where: { paymentId: payment.id, amount: refund.amount, id: { not: refund.id } },
      });
      if (sameAmount > 0) {
        log.error(
          { status: settled },
          'provider answer cannot be attributed: another refund of this payment has the same amount; settle it by hand',
        );
        return 'skipped';
      }
    }
    const updated = await tx.refund.updateMany({
      where: { id: refund.id, status: 'PENDING' },
      data: { status: settled, ...providerRefundId },
    });
    if (updated.count === 0) return 'skipped'; // the handler / a webhook settled it meanwhile
    if (settled === 'FAILED') {
      // Alert: the customer is owed the money (the ledger already moved it to CUSTOMER).
      log.error(
        { failureCode: result.failureCode },
        'provider reports the refund failed; Refund FAILED — retry via POST /v1/platform/refunds/:id/retry',
      );
      return 'done';
    }
    const paymentRefunded = await markPaymentRefundedIfComplete(tx, payment, payment.orderId);
    await queueRefundSucceeded(tx, {
      id: refund.id,
      orderId: payment.orderId,
      subOrderId: refund.subOrderId,
    });
    log.info({ paymentRefunded }, 'pending refund reconciled: succeeded');
    return 'done';
  }, JOB_TX_OPTIONS);
}
