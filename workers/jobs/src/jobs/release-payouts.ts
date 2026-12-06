import {
  computePayoutPostings,
  computeTaxWithholding,
  DomainError,
  Money,
  ORDER_AGGREGATE_TYPE,
  PayoutReleasedEventSchema,
  subOrderNet,
  subOrderPaid,
  taxWithholdingPostings,
  withholdsTax,
} from '@repo/core';
import { prisma, toDbAmount, toMoney } from '@repo/db';
import { ulid } from 'ulid';
import { insertLedger, ledgerGroup, type Posting } from '../domain/ledger';
import { loadTunables, loadWithholdingRates, lockOrder, lockVendorStatus } from '../domain/orders';
import type { Logger } from '../logger';
import type { Tx } from '../outbox/handler';
import {
  forEachCandidate,
  JOB_TX_OPTIONS,
  logHeld,
  type HeldRows,
  type ItemOutcome,
  type JobContext,
  type JobSummary,
} from './run';

interface Candidate {
  id: string;
  orderId: string;
}

/**
 * `release-payouts`: COMPLETED sub-orders, not paid out yet, whose hold period has passed
 * (`completedAt + holdPeriodDays <= now`, DB clock), that carry no PENDING/SUCCEEDED refund and
 * whose vendor is ACTIVE with a confirmed taxpayer type → the vendor's net (minus withheld tax)
 * goes from escrow to its wallet, one transaction per sub-order. A suspended (or otherwise
 * non-ACTIVE) vendor's payouts are held in escrow, not dropped: they are picked up again once the
 * platform reactivates the vendor. Likewise a vendor whose taxpayer type is NULL (shops that
 * predate T11.1, never confirmed by an admin) is held — neither taxed by a guessed type nor paid
 * untaxed — until a PLATFORM_ADMIN sets it (the platform vendor list shows "not set"). Each run counts
 * the payouts held for non-ACTIVE vendors (`held`) and logs them per vendor.
 */
export async function releasePayouts(ctx: JobContext): Promise<JobSummary> {
  const { holdPeriodDays } = await loadTunables();
  const held = logHeld(
    ctx.log,
    // The scan's predicate without its vendor filter, for vendors that are not ACTIVE.
    await prisma.$queryRaw<HeldRows[]>`
      SELECT so.vendor_id AS "vendorId", v.status::text AS "vendorStatus",
             count(*)::int AS "subOrders"
      FROM sub_orders so JOIN vendors v ON v.id = so.vendor_id
      WHERE so.status = 'COMPLETED'
        AND so.payout_released_at IS NULL
        AND so.completed_at + make_interval(days => ${holdPeriodDays}::int)
            <= (now() AT TIME ZONE 'UTC')
        AND NOT EXISTS (
          SELECT 1 FROM refunds r
          WHERE r.sub_order_id = so.id AND r.status IN ('PENDING', 'SUCCEEDED'))
        AND v.status <> 'ACTIVE'
      GROUP BY so.vendor_id, v.status
      ORDER BY so.vendor_id`,
    'payouts held in escrow: vendor not ACTIVE — released after reactivation',
  );
  const summary = await forEachCandidate<Candidate>(
    ctx,
    (afterId, limit) => prisma.$queryRaw<Candidate[]>`
      SELECT so.id, so.order_id AS "orderId" FROM sub_orders so
      WHERE so.status = 'COMPLETED'
        AND so.payout_released_at IS NULL
        AND so.completed_at + make_interval(days => ${holdPeriodDays}::int)
            <= (now() AT TIME ZONE 'UTC')
        AND NOT EXISTS (
          SELECT 1 FROM refunds r
          WHERE r.sub_order_id = so.id AND r.status IN ('PENDING', 'SUCCEEDED'))
        AND EXISTS (
          SELECT 1 FROM vendors v
          WHERE v.id = so.vendor_id AND v.status = 'ACTIVE' AND v.taxpayer_type IS NOT NULL)
        AND so.id > ${afterId}
      ORDER BY so.id
      LIMIT ${limit}::int`,
    (so) =>
      prisma.$transaction((tx) => releasePayout(tx, so, holdPeriodDays, ctx.log), JOB_TX_OPTIONS),
  );
  return { ...summary, held };
}

/**
 * One payout (D7), in the caller's transaction:
 *
 * 1. Lock the ORDER row first (refunds / fulfilment / confirmation take the same first lock), so
 *    two concurrent runs — or a run and an admin refund — serialise here.
 * 2. Re-check under the lock: COMPLETED, `payout_released_at IS NULL`, hold passed (DB clock), no
 *    PENDING/SUCCEEDED refund. Otherwise `skipped` (the other run already paid it). Then lock the
 *    vendor row `FOR SHARE` (`lockVendorStatus`): a suspension or taxpayer-type change committed
 *    before this transaction is seen, one started later (`FOR UPDATE`) waits for this commit, so
 *    the payout is taxed under the type in force when it commits. Not ACTIVE (suspended since the
 *    candidate scan) → `skipped` + warn log; retried after reactivation. Taxpayer type NULL →
 *    `skipped` + warn log; retried once an admin sets it.
 * 3. Wallet must exist in the sub-order currency — else `skipped` + error log (needs a human).
 * 4. Tax withholding (G2) for a HOUSEHOLD / INDIVIDUAL vendor: `computeTaxWithholding` with the
 *    settings' rates (base = subtotal − vendor discount, half-even); tax > net → `skipped` +
 *    error log (stays in escrow, every run, until fixed by hand). COMPANY → nothing withheld.
 * 5. `payout_released_at = now` `WHERE … IS NULL AND status = 'COMPLETED'` (1 row or throw).
 * 6. Ledger group `PAYOUT_OUT` from `computePayoutPostings`: `PLATFORM_ESCROW −paid`,
 *    `VENDOR_WALLET +net` (vendorId set), `PLATFORM_REVENUE +(commission − platformDiscount)`;
 *    zero postings dropped; `assertZeroSum`. Then, when tax > 0, its own `TAX_WITHHOLDING` group
 *    `VENDOR_WALLET −tax`, `TAX_PAYABLE +tax` (both with vendorId), and for every withholding
 *    vendor a `vendor_tax_withholdings` row (base, rates, VAT, PIT, group id; `createdAt` = now).
 * 7. `UPDATE wallets SET balance_amount = balance_amount + (net − tax)` (currency-guarded).
 * 8. Outbox `payout.released {subOrderId, vendorId}` (vendor email reads the ledger amounts).
 */
export async function releasePayout(
  tx: Tx,
  ref: Candidate,
  holdPeriodDays: number,
  log: Logger,
): Promise<ItemOutcome> {
  const order = await lockOrder(tx, ref.orderId);
  if (!order) return 'skipped';
  const [check] = await tx.$queryRaw<{ due: boolean; vendorId: string }[]>`
    SELECT (so.status = 'COMPLETED'
            AND so.payout_released_at IS NULL
            AND so.completed_at + make_interval(days => ${holdPeriodDays}::int)
                <= (now() AT TIME ZONE 'UTC')
            AND NOT EXISTS (
              SELECT 1 FROM refunds r
              WHERE r.sub_order_id = so.id AND r.status IN ('PENDING', 'SUCCEEDED'))) AS due,
           so.vendor_id AS "vendorId"
    FROM sub_orders so
    WHERE so.id = ${ref.id} AND so.order_id = ${ref.orderId}`;
  if (!check?.due) return 'skipped';
  const vendorStatus = await lockVendorStatus(tx, check.vendorId);
  if (vendorStatus !== 'ACTIVE') {
    log.warn(
      { subOrderId: ref.id, vendorId: check.vendorId, vendorStatus },
      'payout held: vendor is not ACTIVE — released after reactivation',
    );
    return 'skipped';
  }
  // Read under the FOR SHARE lock just taken: consistent with the status checked above.
  const { taxpayerType } = await tx.vendor.findUniqueOrThrow({
    where: { id: check.vendorId },
    select: { taxpayerType: true },
  });
  if (taxpayerType === null) {
    log.warn(
      { subOrderId: ref.id, vendorId: check.vendorId },
      'payout held: vendor taxpayer type not confirmed — released once an admin sets it',
    );
    return 'skipped';
  }

  const so = await tx.subOrder.findUniqueOrThrow({
    where: { id: ref.id },
    select: {
      vendorId: true,
      currency: true,
      subtotalAmount: true,
      shippingAmount: true,
      discountAmount: true,
      platformDiscountAmount: true,
      commissionAmount: true,
    },
  });
  const m = (amount: bigint) => toMoney(amount, so.currency);
  const charges = {
    subtotal: m(so.subtotalAmount),
    shipping: m(so.shippingAmount),
    vendorDiscount: m(so.discountAmount),
    platformDiscount: m(so.platformDiscountAmount),
    commission: m(so.commissionAmount),
  };
  const net = subOrderNet(charges);
  const postings: Posting[] = computePayoutPostings({
    paid: subOrderPaid(charges),
    net,
    commission: charges.commission,
    platformDiscount: charges.platformDiscount,
  })
    .filter((p) => !Money.isZero(p.amount))
    .map((p) => (p.account === 'VENDOR_WALLET' ? { ...p, vendorId: so.vendorId } : p));

  const wallet = await tx.wallet.findUnique({
    where: { vendorId: so.vendorId },
    select: { id: true, balanceCurrency: true },
  });
  if (!wallet || wallet.balanceCurrency !== so.currency) {
    log.error(
      {
        subOrderId: ref.id,
        vendorId: so.vendorId,
        currency: so.currency,
        walletCurrency: wallet?.balanceCurrency ?? null,
      },
      'payout skipped: vendor wallet missing or in another currency — resolve manually',
    );
    return 'skipped';
  }

  // Tax withheld for HOUSEHOLD / INDIVIDUAL vendors (G2), rates read in this transaction. A tax
  // above the net (extreme commission / rates) cannot be withheld: skipped + error log, like the
  // wallet-currency case — the sub-order stays in escrow until a human fixes the data or rates.
  const rates = withholdsTax(taxpayerType) ? await loadWithholdingRates(tx) : null;
  let withholding: ReturnType<typeof computeTaxWithholding> = null;
  if (rates) {
    try {
      withholding = computeTaxWithholding({
        taxpayerType,
        subtotal: charges.subtotal,
        vendorDiscount: charges.vendorDiscount,
        net,
        ...rates,
      });
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      log.error(
        { subOrderId: ref.id, vendorId: so.vendorId, net, rates, reason: error.params.reason },
        'payout skipped: tax cannot be withheld (e.g. it would exceed the net) — resolve manually',
      );
      return 'skipped';
    }
  }
  const withheld = withholding?.total ?? Money.zero(so.currency);

  const marked = await tx.subOrder.updateMany({
    where: { id: ref.id, status: 'COMPLETED', payoutReleasedAt: null },
    data: { payoutReleasedAt: order.dbNow },
  });
  if (marked.count !== 1) throw new Error(`payout: sub-order ${ref.id} changed under the lock`);

  await insertLedger(tx, ledgerGroup(postings, 'PAYOUT_OUT', ref.orderId, ref.id));

  if (withholding && rates) {
    // Own group right after the payout: VENDOR_WALLET −tax, TAX_PAYABLE +tax (both carry the
    // vendor so the tax can be attributed per shop from the ledger too).
    const taxRows = Money.isZero(withheld)
      ? []
      : ledgerGroup(
          taxWithholdingPostings(withheld).map((p) => ({ ...p, vendorId: so.vendorId })),
          'TAX_WITHHOLDING',
          ref.orderId,
          ref.id,
        );
    await insertLedger(tx, taxRows);
    await tx.vendorTaxWithholding.create({
      data: {
        id: ulid(),
        vendorId: so.vendorId,
        subOrderId: ref.id,
        taxpayerType,
        currency: so.currency,
        baseAmount: toDbAmount(withholding.base),
        vatBps: rates.vatBps,
        pitBps: rates.pitBps,
        vatAmount: toDbAmount(withholding.vat),
        pitAmount: toDbAmount(withholding.pit),
        txnGroupId: taxRows[0]?.txnGroupId ?? null,
        createdAt: order.dbNow,
      },
    });
  }

  const credit = Money.subtract(net, withheld);
  const credited = await tx.$executeRaw`
    UPDATE wallets
    SET balance_amount = balance_amount + ${toDbAmount(credit)},
        updated_at = (now() AT TIME ZONE 'UTC')
    WHERE id = ${wallet.id} AND balance_currency = ${so.currency}::"Currency"`;
  if (credited !== 1) throw new Error(`payout: wallet ${wallet.id} changed under the lock`);

  await tx.outboxEvent.create({
    data: {
      id: ulid(),
      aggregateType: ORDER_AGGREGATE_TYPE,
      aggregateId: ref.orderId,
      eventType: 'payout.released',
      payload: PayoutReleasedEventSchema.parse({ subOrderId: ref.id, vendorId: so.vendorId }),
    },
  });
  log.info(
    { subOrderId: ref.id, vendorId: so.vendorId, net, taxWithheld: withheld },
    'payout released',
  );
  return 'done';
}
