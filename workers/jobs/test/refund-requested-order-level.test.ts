import type { PaymentProvider, RefundInput, RefundResult } from '@repo/payments';
import { ulid } from 'ulid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHandlers } from '../src/handlers';
import { releasePayouts } from '../src/jobs/release-payouts';
import { DEAD_LETTER_AT, OutboxDispatcher } from '../src/outbox/dispatcher';
import type { Providers } from '../src/payments/providers';
import { FakeMailer, eventRow, insertEvent, prisma, resetDb, silentLog } from './support/fixtures';
import {
  DAY,
  groupSums,
  ledgerOf,
  makeMarketOrder,
  makeSettings,
  setSubOrderTime,
} from './support/market';

// Order-level refunds (plan 2026-11-26 T8.4): the API refunded a duplicate payment — a Refund row
// with `orderId` and no sub-order — and wrote `refund.requested { subOrderId: null }`.

const SUCCEEDED = (input: RefundInput): Promise<RefundResult> =>
  Promise.resolve({
    providerRefundId: `re-${input.refundId}`,
    status: 'SUCCEEDED',
    failureCode: null,
    raw: {},
  });

function fakeProvider(
  behaviour: (input: RefundInput) => Promise<RefundResult> = SUCCEEDED,
): PaymentProvider & { calls: RefundInput[] } {
  const calls: RefundInput[] = [];
  return {
    id: 'VNPAY',
    currencies: ['VND'],
    calls,
    createSession() {
      return Promise.reject(new Error('not used by this handler'));
    },
    verifyWebhook() {
      throw new Error('not used by the worker');
    },
    refund(input) {
      calls.push(input);
      return behaviour(input);
    },
    lookupRefund() {
      return Promise.reject(new Error('not used by this handler'));
    },
  };
}

function dispatcherWith(providers: Providers): OutboxDispatcher {
  return new OutboxDispatcher(
    createHandlers({
      mailer: new FakeMailer(),
      providers,
      webOrigin: 'http://web.test',
      adminOrigin: 'http://admin.test',
      apiPublicUrl: 'http://api.test',
    }),
    silentLog,
    { batchSize: 10, concurrency: 1, pollIntervalMs: 10 },
  );
}

/**
 * A PAID order (its sub-order is still being fulfilled) with the sale payment and a second,
 * duplicate CONFIRMED payment of the same amount that the API has refunded at order level.
 */
async function duplicateRefund() {
  const fixture = await makeMarketOrder({
    status: 'PAID',
    subOrders: [{ status: 'PROCESSING' }],
    payment: { status: 'CONFIRMED', providerTxnId: 'vnp-sale', providerRef: '20261126090000' },
  });
  const sale = fixture.payment;
  if (!sale) throw new Error('setup');
  const duplicate = await prisma.payment.create({
    data: {
      id: ulid(),
      orderId: fixture.order.id,
      provider: 'VNPAY',
      status: 'CONFIRMED',
      attemptNo: sale.attemptNo + 1,
      amount: sale.amount,
      currency: 'VND',
      providerTxnId: 'vnp-duplicate',
      providerRef: '20261126091500',
    },
  });
  const refund = await prisma.refund.create({
    data: {
      id: ulid(),
      orderId: fixture.order.id,
      paymentId: duplicate.id,
      amount: duplicate.amount,
      currency: 'VND',
      status: 'PENDING',
      reason: 'customer paid twice',
      requestedById: fixture.customer.id,
    },
  });
  const event = await insertEvent('refund.requested', {
    refundId: refund.id,
    orderId: fixture.order.id,
    subOrderId: null,
  });
  return { ...fixture, sale, duplicate, refund, event };
}

const refundRow = (id: string) => prisma.refund.findUniqueOrThrow({ where: { id } });
const paymentStatus = async (id: string) =>
  (await prisma.payment.findUniqueOrThrow({ where: { id } })).status;

describe('refund.requested handler — order-level refund of a duplicate payment', () => {
  beforeEach(() => resetDb());
  afterAll(() => prisma.$disconnect());

  it('refunds the duplicate payment at the provider and marks only that payment REFUNDED', async () => {
    const vnpay = fakeProvider();
    const { refund, event, sale, duplicate, customer, subOrders } = await duplicateRefund();
    const ledgerBefore = await prisma.ledgerEntry.count();

    await dispatcherWith({ VNPAY: vnpay }).pollOnce();

    expect(vnpay.calls).toEqual([
      {
        refundId: refund.id,
        paymentId: duplicate.id,
        providerTxnId: 'vnp-duplicate',
        providerRef: '20261126091500',
        amount: { amount: 125_000, currency: 'VND' },
        paymentAmount: { amount: 125_000, currency: 'VND' },
        reason: 'customer paid twice',
        initiatedBy: customer.id,
      },
    ]);
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'SUCCEEDED',
      providerRefundId: `re-${refund.id}`,
      subOrderId: null,
    });
    // The whole duplicate is back with the customer although the sub-order is still open; the
    // sale payment, the sub-order and the books are untouched.
    expect(await paymentStatus(duplicate.id)).toBe('REFUNDED');
    expect(await paymentStatus(sale.id)).toBe('CONFIRMED');
    const subOrder = await prisma.subOrder.findUniqueOrThrow({
      where: { id: subOrders[0]?.subOrder.id ?? '' },
    });
    expect(subOrder.status).toBe('PROCESSING');
    expect(await prisma.ledgerEntry.count()).toBe(ledgerBefore);
    expect((await eventRow(event.id)).processedAt).not.toBeNull();
  });

  it('FAILED at the provider → Refund FAILED, the duplicate payment stays CONFIRMED', async () => {
    const vnpay = fakeProvider(() =>
      Promise.resolve({ providerRefundId: null, status: 'FAILED', failureCode: '94', raw: {} }),
    );
    const { refund, event, duplicate } = await duplicateRefund();

    await dispatcherWith({ VNPAY: vnpay }).pollOnce();

    expect(await refundRow(refund.id)).toMatchObject({ status: 'FAILED', providerRefundId: null });
    expect(await paymentStatus(duplicate.id)).toBe('CONFIRMED');
    expect((await eventRow(event.id)).processedAt).not.toBeNull();
  });

  it('is idempotent: a redelivered event does not call the provider again', async () => {
    const vnpay = fakeProvider();
    const { refund, order } = await duplicateRefund();
    await dispatcherWith({ VNPAY: vnpay }).pollOnce();

    const again = await insertEvent('refund.requested', {
      refundId: refund.id,
      orderId: order.id,
      subOrderId: null,
    });
    await dispatcherWith({ VNPAY: vnpay }).pollOnce();

    expect(vnpay.calls).toHaveLength(1);
    expect((await eventRow(again.id)).processedAt).not.toBeNull();
  });

  it('a sub-order refund of the sale payment still waits for every sub-order', async () => {
    // The duplicate was refunded (order-level, SUCCEEDED); now one of two sub-orders is refunded
    // against the sale payment: that payment must stay CONFIRMED for the other sub-order.
    const fixture = await makeMarketOrder({
      status: 'PARTIALLY_REFUNDED',
      subOrders: [{ status: 'REFUNDED' }, { status: 'PROCESSING' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'vnp-sale', providerRef: '20261126090000' },
    });
    const sale = fixture.payment;
    const first = fixture.subOrders[0];
    if (!sale || !first) throw new Error('setup');
    const duplicate = await prisma.payment.create({
      data: {
        id: ulid(),
        orderId: fixture.order.id,
        provider: 'VNPAY',
        status: 'REFUNDED',
        attemptNo: sale.attemptNo + 1,
        amount: sale.amount,
        currency: 'VND',
        providerTxnId: 'vnp-duplicate',
      },
    });
    await prisma.refund.create({
      data: {
        id: ulid(),
        orderId: fixture.order.id,
        paymentId: duplicate.id,
        amount: duplicate.amount,
        currency: 'VND',
        status: 'SUCCEEDED',
        reason: 'customer paid twice',
        requestedById: fixture.customer.id,
      },
    });
    const refund = await prisma.refund.create({
      data: {
        id: ulid(),
        subOrderId: first.subOrder.id,
        paymentId: sale.id,
        amount: first.paid,
        currency: 'VND',
        status: 'PENDING',
        reason: 'damaged item',
        requestedById: fixture.customer.id,
      },
    });
    await insertEvent('refund.requested', {
      refundId: refund.id,
      orderId: fixture.order.id,
      subOrderId: first.subOrder.id,
    });

    await dispatcherWith({ VNPAY: fakeProvider() }).pollOnce();

    expect((await refundRow(refund.id)).status).toBe('SUCCEEDED');
    expect(await paymentStatus(sale.id)).toBe('CONFIRMED');
  });

  it('dead-letters an event whose order or sub-order does not match the refund', async () => {
    const { refund, subOrders } = await duplicateRefund();
    await dispatcherWith({ VNPAY: fakeProvider() }).pollOnce(); // settles the real event

    const foreignOrder = await insertEvent('refund.requested', {
      refundId: refund.id,
      orderId: ulid(),
      subOrderId: null,
    });
    const withSubOrder = await insertEvent('refund.requested', {
      refundId: refund.id,
      orderId: refund.orderId ?? '',
      subOrderId: subOrders[0]?.subOrder.id ?? '',
    });
    await dispatcherWith({ VNPAY: fakeProvider() }).pollOnce();

    expect((await eventRow(foreignOrder.id)).nextAttemptAt).toEqual(DEAD_LETTER_AT);
    expect((await eventRow(withSubOrder.id)).nextAttemptAt).toEqual(DEAD_LETTER_AT);
  });
});

describe('release-payouts with a refunded duplicate payment', () => {
  beforeEach(async () => {
    await resetDb();
    await makeSettings({ holdPeriodDays: 7 });
  });

  it('an order-level refund does not block the payout, and the order escrow ends at 0', async () => {
    const { order, subOrders, payment, customer } = await makeMarketOrder({
      status: 'COMPLETED',
      subOrders: [{ status: 'COMPLETED' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'vnp-sale' },
    });
    const sub = subOrders[0];
    if (!sub || !payment) throw new Error('setup');
    await setSubOrderTime(sub.subOrder.id, 'completed_at', -8 * DAY);
    const duplicate = await prisma.payment.create({
      data: {
        id: ulid(),
        orderId: order.id,
        provider: 'VNPAY',
        status: 'CONFIRMED',
        attemptNo: payment.attemptNo + 1,
        amount: payment.amount,
        currency: 'VND',
        providerTxnId: 'vnp-duplicate',
      },
    });
    // The books as the API leaves them: escrow IN of the sale (per sub-order), the order-level
    // escrow IN of the duplicate, and its order-level refund (still PENDING at the provider).
    const group = (
      entryType: 'ESCROW_IN' | 'REFUND',
      escrow: bigint,
      subOrderId: string | null,
    ) => {
      const txnGroupId = ulid();
      return [
        { account: 'CUSTOMER' as const, amount: -escrow },
        { account: 'PLATFORM_ESCROW' as const, amount: escrow },
      ].map((e) => ({
        ...e,
        id: ulid(),
        txnGroupId,
        entryType,
        currency: 'VND' as const,
        orderId: order.id,
        subOrderId,
      }));
    };
    await prisma.ledgerEntry.createMany({
      data: [
        ...group('ESCROW_IN', sub.paid, sub.subOrder.id),
        ...group('ESCROW_IN', duplicate.amount, null),
        ...group('REFUND', -duplicate.amount, null),
      ],
    });
    await prisma.refund.create({
      data: {
        id: ulid(),
        orderId: order.id,
        paymentId: duplicate.id,
        amount: duplicate.amount,
        currency: 'VND',
        status: 'PENDING',
        reason: 'customer paid twice',
        requestedById: customer.id,
      },
    });

    expect(await releasePayouts({ log: silentLog, batchSize: 10 })).toMatchObject({
      candidates: 1,
      done: 1,
    });

    const paidOut = await prisma.subOrder.findUniqueOrThrow({ where: { id: sub.subOrder.id } });
    expect(paidOut.payoutReleasedAt).not.toBeNull();
    const entries = await ledgerOf({ orderId: order.id });
    for (const sum of groupSums(entries)) expect(sum).toBe(0n);
    const escrow = entries
      .filter((e) => e.account === 'PLATFORM_ESCROW')
      .reduce((sum, e) => sum + e.amount, 0n);
    expect(escrow).toBe(0n);
  });
});
