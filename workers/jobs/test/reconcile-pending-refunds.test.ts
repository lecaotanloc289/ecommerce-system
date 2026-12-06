import { DomainError } from '@repo/core';
import type { PaymentProvider, RefundLookupInput, RefundLookupResult } from '@repo/payments';
import { ulid } from 'ulid';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { reconcilePendingRefunds } from '../src/jobs/reconcile-pending-refunds';
import { DEAD_LETTER_AT } from '../src/outbox/dispatcher';
import type { Providers } from '../src/payments/providers';
import { insertEvent, prisma, resetDb, silentLog } from './support/fixtures';
import { makeMarketOrder, type SubOrderSpec } from './support/market';

type Lookup = (input: RefundLookupInput) => Promise<RefundLookupResult>;

const answer = (
  status: RefundLookupResult['status'],
  overrides: Partial<RefundLookupResult> = {},
): RefundLookupResult => ({
  status,
  providerRefundId: null,
  failureCode: null,
  exact: true,
  raw: {},
  ...overrides,
});

/** Records lookups; `behaviour` decides what the provider knows. */
function fakeProvider(
  behaviour: Lookup = (input) =>
    Promise.resolve(answer('SUCCEEDED', { providerRefundId: `re-${input.refundId}` })),
): PaymentProvider & { lookups: RefundLookupInput[] } {
  const lookups: RefundLookupInput[] = [];
  return {
    id: 'VNPAY',
    currencies: ['VND'],
    lookups,
    createSession() {
      return Promise.reject(new Error('not used by this job'));
    },
    verifyWebhook() {
      throw new Error('not used by the worker');
    },
    refund() {
      return Promise.reject(new Error('the reconcile job never requests a refund'));
    },
    lookupRefund(input) {
      lookups.push(input);
      return behaviour(input);
    },
  };
}

const HOUR_MS = 3_600_000;

interface Options {
  /** Sub-orders of the order; all are REFUNDED with a PENDING Refund unless `refunded` says less. */
  subOrders?: Partial<SubOrderSpec>[];
  /** How many of the sub-orders were refunded (the rest are still PROCESSING). Default: all. */
  refunded?: number;
  /** Age of the Refund rows. Default one hour (well past `afterMinutes`). */
  ageMs?: number;
  providerRefundId?: string | null;
  providerTxnId?: string | null;
}

/** A paid order whose refunds the provider left PENDING (API + handler already ran). */
async function pendingRefunds(options: Options = {}) {
  const specs = options.subOrders ?? [{}];
  const refunded = options.refunded ?? specs.length;
  const fixture = await makeMarketOrder({
    status: refunded === specs.length ? 'PAID' : 'PARTIALLY_REFUNDED',
    subOrders: specs.map((spec, i) => ({
      ...spec,
      status: i < refunded ? ('REFUNDED' as const) : ('PROCESSING' as const),
    })),
    payment: {
      status: 'CONFIRMED',
      providerTxnId: options.providerTxnId === undefined ? 'vnp-txn-1' : options.providerTxnId,
      providerRef: '20261123101500',
    },
  });
  const paymentId = fixture.payment?.id ?? '';
  const refunds = [];
  for (const { subOrder, paid } of fixture.subOrders.slice(0, refunded)) {
    refunds.push(
      await prisma.refund.create({
        data: {
          id: ulid(),
          subOrderId: subOrder.id,
          paymentId,
          amount: paid,
          currency: 'VND',
          status: 'PENDING',
          reason: 'damaged item',
          requestedById: fixture.customer.id,
          providerRefundId: options.providerRefundId ?? null,
          createdAt: new Date(Date.now() - (options.ageMs ?? HOUR_MS)),
        },
      }),
    );
  }
  return { ...fixture, paymentId, refunds };
}

const run = (providers: Providers, afterMinutes = 15) =>
  reconcilePendingRefunds({ log: silentLog, batchSize: 2, providers, afterMinutes });

const refundRow = (id: string) => prisma.refund.findUniqueOrThrow({ where: { id } });
const paymentRow = (id: string) => prisma.payment.findUniqueOrThrow({ where: { id } });
const first = <T>(items: T[]): T => {
  const [item] = items;
  if (item === undefined) throw new Error('fixture is empty');
  return item;
};

describe('reconcile-pending-refunds', () => {
  beforeEach(() => resetDb());
  afterAll(() => prisma.$disconnect());

  it('asks the provider about a PENDING refund and settles it SUCCEEDED (+ Payment REFUNDED)', async () => {
    const vnpay = fakeProvider();
    const { refunds, paymentId } = await pendingRefunds({ providerRefundId: 're-known' });
    const refund = first(refunds);
    const ledgerBefore = await prisma.ledgerEntry.findMany();

    expect(await run({ VNPAY: vnpay })).toEqual({ candidates: 1, done: 1, skipped: 0, failed: 0 });

    expect(vnpay.lookups).toEqual([
      {
        refundId: refund.id,
        providerRefundId: 're-known',
        paymentId,
        providerTxnId: 'vnp-txn-1',
        providerRef: '20261123101500',
        amount: { amount: 125_000, currency: 'VND' },
      },
    ]);
    expect(await refundRow(refund.id)).toMatchObject({
      status: 'SUCCEEDED',
      providerRefundId: `re-${refund.id}`,
    });
    // The only sub-order is refunded and the refund covers the payment.
    expect((await paymentRow(paymentId)).status).toBe('REFUNDED');
    // D12: the ledger was written when the refund was created — never here.
    expect(await prisma.ledgerEntry.findMany()).toEqual(ledgerBefore);
    // T11.2: buyer email queued with the SUCCEEDED mark.
    const succeeded = await prisma.outboxEvent.findMany({
      where: { eventType: 'refund.succeeded' },
    });
    expect(succeeded.map((e) => (e.payload as { refundId: string }).refundId)).toEqual([refund.id]);

    // Nothing left to do on the next run.
    expect((await run({ VNPAY: vnpay })).candidates).toBe(0);
    expect(vnpay.lookups).toHaveLength(1);
  });

  it('leaves refunds younger than the threshold alone', async () => {
    const vnpay = fakeProvider();
    const { refunds } = await pendingRefunds({ ageMs: 5 * 60_000 });

    expect((await run({ VNPAY: vnpay }, 15)).candidates).toBe(0);
    expect(vnpay.lookups).toHaveLength(0);
    expect((await refundRow(first(refunds).id)).status).toBe('PENDING');

    // The same refund is due with a shorter threshold.
    expect((await run({ VNPAY: vnpay }, 1)).done).toBe(1);
  });

  it('leaves a refund to the handler while its refund.requested event is pending or retrying', async () => {
    const vnpay = fakeProvider();
    const { refunds, order, subOrders } = await pendingRefunds();
    const refund = first(refunds);
    const payload = {
      refundId: refund.id,
      orderId: order.id,
      subOrderId: first(subOrders).subOrder.id,
    };
    const event = await insertEvent('refund.requested', payload, {
      attempts: 3,
      nextAttemptAt: new Date(Date.now() + HOUR_MS),
    });

    expect((await run({ VNPAY: vnpay })).candidates).toBe(0);
    expect(vnpay.lookups).toHaveLength(0);

    // Dead-lettered: the handler gave up, so the job takes over.
    await prisma.outboxEvent.update({
      where: { id: event.id },
      data: { nextAttemptAt: DEAD_LETTER_AT },
    });
    expect((await run({ VNPAY: vnpay })).done).toBe(1);
    expect((await refundRow(refund.id)).status).toBe('SUCCEEDED');
  });

  it('picks up a refund whose event was processed with a PENDING outcome', async () => {
    const { refunds, order, subOrders } = await pendingRefunds();
    const refund = first(refunds);
    const event = await insertEvent('refund.requested', {
      refundId: refund.id,
      orderId: order.id,
      subOrderId: first(subOrders).subOrder.id,
    });
    await prisma.outboxEvent.update({ where: { id: event.id }, data: { processedAt: new Date() } });

    expect((await run({ VNPAY: fakeProvider() })).done).toBe(1);
    expect((await refundRow(refund.id)).status).toBe('SUCCEEDED');
  });

  it('FAILED at the provider → Refund FAILED, ledger and payment untouched', async () => {
    const vnpay = fakeProvider(() =>
      Promise.resolve(answer('FAILED', { providerRefundId: 're-9', failureCode: '09' })),
    );
    const { refunds, paymentId } = await pendingRefunds();
    const ledgerBefore = await prisma.ledgerEntry.findMany();

    expect(await run({ VNPAY: vnpay })).toMatchObject({ done: 1, failed: 0 });

    expect(await refundRow(first(refunds).id)).toMatchObject({
      status: 'FAILED',
      providerRefundId: 're-9',
    });
    expect((await paymentRow(paymentId)).status).toBe('CONFIRMED');
    expect(await prisma.ledgerEntry.findMany()).toEqual(ledgerBefore);
  });

  it('still PENDING at the provider → stays PENDING, a newly learned provider id is stored', async () => {
    const vnpay = fakeProvider(() =>
      Promise.resolve(answer('PENDING', { providerRefundId: 're-late', failureCode: 'pending' })),
    );
    const { refunds, paymentId } = await pendingRefunds();

    expect(await run({ VNPAY: vnpay })).toEqual({ candidates: 1, done: 0, skipped: 1, failed: 0 });

    expect(await refundRow(first(refunds).id)).toMatchObject({
      status: 'PENDING',
      providerRefundId: 're-late',
    });
    expect((await paymentRow(paymentId)).status).toBe('CONFIRMED');
  });

  it('still PENDING by payment + amount → the provider id is not recorded (it may be a sibling refund)', async () => {
    // VNPay reports "a refund of 125 000đ is in flight"; both sibling refunds have that amount,
    // and one of them may never have reached VNPay (dead-lettered request).
    const inexact = fakeProvider(() =>
      Promise.resolve(
        answer('PENDING', { providerRefundId: '14226999', failureCode: '05', exact: false }),
      ),
    );
    const { refunds } = await pendingRefunds({ subOrders: [{}, {}] });

    expect(await run({ VNPAY: inexact })).toEqual({
      candidates: 2,
      done: 0,
      skipped: 2,
      failed: 0,
    });
    // A stored provider id would make the refund.requested handler skip the provider call when
    // the dead-lettered request is requeued.
    for (const refund of refunds) {
      expect(await refundRow(refund.id)).toMatchObject({
        status: 'PENDING',
        providerRefundId: null,
      });
    }
  });

  it('NOT_FOUND at the provider → never guessed FAILED: the row stays PENDING', async () => {
    const vnpay = fakeProvider(() => Promise.resolve(answer('NOT_FOUND', { failureCode: '91' })));
    const { refunds } = await pendingRefunds();
    const before = await refundRow(first(refunds).id);

    expect(await run({ VNPAY: vnpay })).toEqual({ candidates: 1, done: 0, skipped: 1, failed: 0 });
    expect(await refundRow(before.id)).toEqual(before);
  });

  it('keeps the payment CONFIRMED while another sub-order is not refunded', async () => {
    const { refunds, paymentId } = await pendingRefunds({ subOrders: [{}, {}], refunded: 1 });

    expect((await run({ VNPAY: fakeProvider() })).done).toBe(1);

    expect((await refundRow(first(refunds).id)).status).toBe('SUCCEEDED');
    expect((await paymentRow(paymentId)).status).toBe('CONFIRMED');
  });

  it('settles an order-level refund of a duplicate payment: only that payment becomes REFUNDED', async () => {
    const vnpay = fakeProvider();
    const { order, customer, payment } = await makeMarketOrder({
      status: 'PAID',
      subOrders: [{ status: 'PROCESSING' }],
      payment: { status: 'CONFIRMED', providerTxnId: 'vnp-sale', providerRef: '20261123101500' },
    });
    const duplicate = await prisma.payment.create({
      data: {
        id: ulid(),
        orderId: order.id,
        provider: 'VNPAY',
        status: 'CONFIRMED',
        attemptNo: 2,
        amount: order.grandTotalAmount,
        currency: 'VND',
        providerTxnId: 'vnp-duplicate',
        providerRef: '20261123103000',
      },
    });
    const refund = await prisma.refund.create({
      data: {
        id: ulid(),
        orderId: order.id,
        paymentId: duplicate.id,
        amount: duplicate.amount,
        currency: 'VND',
        status: 'PENDING',
        reason: 'duplicate payment',
        requestedById: customer.id,
        createdAt: new Date(Date.now() - HOUR_MS),
      },
    });

    expect(await run({ VNPAY: vnpay })).toEqual({ candidates: 1, done: 1, skipped: 0, failed: 0 });

    expect(vnpay.lookups).toMatchObject([{ refundId: refund.id, providerTxnId: 'vnp-duplicate' }]);
    expect((await refundRow(refund.id)).status).toBe('SUCCEEDED');
    // It pays for no sub-order, so the open sub-order does not hold it back …
    expect((await paymentRow(duplicate.id)).status).toBe('REFUNDED');
    // … while the sale payment is untouched.
    expect((await paymentRow(payment?.id ?? '')).status).toBe('CONFIRMED');
  });

  it('two runs in parallel settle each sibling refund once and mark the payment REFUNDED', async () => {
    const vnpay = fakeProvider();
    const { refunds, paymentId } = await pendingRefunds({ subOrders: [{}, {}, {}] });

    const [a, b] = await Promise.all([run({ VNPAY: vnpay }), run({ VNPAY: vnpay })]);

    expect(a.failed + b.failed).toBe(0);
    expect(a.done + b.done).toBe(refunds.length);
    for (const refund of refunds) expect((await refundRow(refund.id)).status).toBe('SUCCEEDED');
    expect((await paymentRow(paymentId)).status).toBe('REFUNDED');
  });

  it('a lookup by payment + amount is not applied when a sibling refund has the same amount', async () => {
    const inexact = fakeProvider(() => Promise.resolve(answer('SUCCEEDED', { exact: false })));
    const { refunds, paymentId } = await pendingRefunds({ subOrders: [{}, {}] });

    expect(await run({ VNPAY: inexact })).toEqual({
      candidates: 2,
      done: 0,
      skipped: 2,
      failed: 0,
    });
    for (const refund of refunds) expect((await refundRow(refund.id)).status).toBe('PENDING');
    expect((await paymentRow(paymentId)).status).toBe('CONFIRMED');
  });

  it('a retried refund shares its amount with the FAILED original: an inexact answer is not applied', async () => {
    const inexact = fakeProvider(() => Promise.resolve(answer('FAILED', { exact: false })));
    const { refunds, paymentId, customer } = await pendingRefunds();
    const original = first(refunds);
    await prisma.refund.update({ where: { id: original.id }, data: { status: 'FAILED' } });
    const retry = await prisma.refund.create({
      data: {
        id: ulid(),
        subOrderId: original.subOrderId,
        paymentId,
        amount: original.amount,
        currency: 'VND',
        status: 'PENDING',
        reason: `retry of refund ${original.id}`,
        requestedById: customer.id,
        createdAt: new Date(Date.now() - HOUR_MS),
      },
    });

    expect(await run({ VNPAY: inexact })).toMatchObject({ candidates: 1, done: 0, skipped: 1 });
    expect((await refundRow(retry.id)).status).toBe('PENDING');
  });

  it('a lookup by payment + amount is applied when the amount is unique among the payment refunds', async () => {
    const inexact = fakeProvider((input) =>
      Promise.resolve(
        // VNPay reports the 225 000đ refund only; the other sub-order's is unknown to it.
        input.amount.amount === 225_000
          ? answer('SUCCEEDED', { providerRefundId: '14226999', exact: false })
          : answer('NOT_FOUND', { exact: false }),
      ),
    );
    const { refunds, paymentId } = await pendingRefunds({
      subOrders: [{}, { subtotal: 200_000n }],
    });

    expect(await run({ VNPAY: inexact })).toMatchObject({ candidates: 2, done: 1, skipped: 1 });

    const rows = await Promise.all(refunds.map((r) => refundRow(r.id)));
    expect(rows.map((r) => [Number(r.amount), r.status, r.providerRefundId])).toEqual([
      [125_000, 'PENDING', null],
      [225_000, 'SUCCEEDED', '14226999'],
    ]);
    expect((await paymentRow(paymentId)).status).toBe('CONFIRMED');
  });

  it('does not overwrite a refund the handler or a webhook settled during the lookup', async () => {
    const { refunds } = await pendingRefunds();
    const refund = first(refunds);
    const vnpay = fakeProvider(async () => {
      await prisma.refund.update({ where: { id: refund.id }, data: { status: 'SUCCEEDED' } });
      return answer('FAILED');
    });

    expect(await run({ VNPAY: vnpay })).toEqual({ candidates: 1, done: 0, skipped: 1, failed: 0 });
    expect((await refundRow(refund.id)).status).toBe('SUCCEEDED');
  });

  it('counts a provider outage as failed (retried next run) and keeps going with the other rows', async () => {
    const { refunds } = await pendingRefunds({ subOrders: [{}, { subtotal: 200_000n }] });
    const vnpay = fakeProvider((input) =>
      input.amount.amount === 125_000
        ? Promise.reject(
            new DomainError('payment.error.provider-unavailable', { provider: 'VNPAY' }),
          )
        : Promise.resolve(answer('SUCCEEDED')),
    );

    expect(await run({ VNPAY: vnpay })).toEqual({ candidates: 2, done: 1, skipped: 0, failed: 1 });

    const rows = await Promise.all(refunds.map((r) => refundRow(r.id)));
    expect(rows.map((r) => r.status)).toEqual(['PENDING', 'SUCCEEDED']);
  });

  it('skips what it cannot ask about: refused lookup, unconfigured provider, no provider transaction', async () => {
    const refused = fakeProvider(() =>
      Promise.reject(new DomainError('common.error.validation-failed', { provider: 'VNPAY' })),
    );
    const one = await pendingRefunds();
    expect(await run({ VNPAY: refused })).toEqual({
      candidates: 1,
      done: 0,
      skipped: 1,
      failed: 0,
    });
    expect(await run({})).toEqual({ candidates: 1, done: 0, skipped: 1, failed: 0 });
    expect((await refundRow(first(one.refunds).id)).status).toBe('PENDING');

    await resetDb();
    const vnpay = fakeProvider();
    const two = await pendingRefunds({ providerTxnId: null });
    expect(await run({ VNPAY: vnpay })).toEqual({ candidates: 1, done: 0, skipped: 1, failed: 0 });
    expect(vnpay.lookups).toHaveLength(0);
    expect((await refundRow(first(two.refunds).id)).status).toBe('PENDING');
  });
});
