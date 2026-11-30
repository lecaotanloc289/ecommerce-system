import Stripe from 'stripe';
import { monotonicFactory } from 'ulid';
import { type TestApp, createTestApp, makeProduct, makeUser, makeVendor } from '../support';

const ulid = monotonicFactory();

const STRIPE_SECRET = 'whsec_test_secret';
/** paid_i of every sub-order in these fixtures. */
const PAID = 230_000;

interface RefundEventOptions {
  status?: string;
  failureReason?: string;
  amount?: number;
  currency?: string;
  paymentIntent?: string;
  providerRefundId?: string;
  /** `metadata.refundId`; `null` = a refund without our id (e.g. made in the Stripe dashboard). */
  refundId: string | null;
}

/** A Stripe `refund.updated` / `refund.failed` / `charge.refund.updated` event body. */
function refundEvent(type: string, paymentIntent: string, options: RefundEventOptions): string {
  return JSON.stringify({
    id: `evt_${ulid()}`,
    object: 'event',
    type,
    created: 1_795_000_000,
    data: {
      object: {
        id: options.providerRefundId ?? 're_test_1',
        object: 'refund',
        amount: options.amount ?? PAID,
        currency: options.currency ?? 'vnd',
        status: options.status ?? 'succeeded',
        ...(options.failureReason ? { failure_reason: options.failureReason } : {}),
        payment_intent: options.paymentIntent ?? paymentIntent,
        metadata: options.refundId === null ? {} : { refundId: options.refundId },
      },
    },
  });
}

describe('Stripe refund webhook → Refund settlement (Testcontainers)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  /**
   * An order whose first `refunded` sub-orders were refunded by the API (sub-order REFUNDED,
   * ledger moved, Refund PENDING) and whose provider refund is still in flight — written
   * straight to the DB, independent of the refund endpoint.
   */
  async function refundedOrder(
    options: { subOrders?: number; refunded?: number; provider?: 'STRIPE' | 'VNPAY' } = {},
  ) {
    const count = options.subOrders ?? 1;
    const refunded = options.refunded ?? count;
    const customer = await makeUser(t.db);
    const orderId = ulid();
    const paymentIntent = `pi_${orderId}`;
    await t.db.order.create({
      data: {
        id: orderId,
        customerId: customer.id,
        status: refunded === count ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
        currency: 'VND',
        itemsTotalAmount: BigInt(200_000 * count),
        shippingTotalAmount: BigInt(30_000 * count),
        grandTotalAmount: BigInt(PAID * count),
        idempotencyKey: ulid(),
      },
    });
    const payment = await t.db.payment.create({
      data: {
        id: ulid(),
        orderId,
        provider: options.provider ?? 'STRIPE',
        status: 'CONFIRMED',
        amount: BigInt(PAID * count),
        currency: 'VND',
        providerTxnId: paymentIntent,
      },
    });
    const refunds = [];
    for (let i = 0; i < count; i += 1) {
      const { vendor } = await makeVendor(t.db);
      const product = await makeProduct(t.db, { vendorId: vendor.id });
      const variant = product.variants[0];
      if (!variant) throw new Error('no variant');
      const subOrderId = ulid();
      await t.db.subOrder.create({
        data: {
          id: subOrderId,
          orderId,
          vendorId: vendor.id,
          status: i < refunded ? 'REFUNDED' : 'PROCESSING',
          subtotalAmount: 200_000n,
          shippingAmount: 30_000n,
          commissionAmount: 20_000n,
          currency: 'VND',
          shippingAddress: { recipientName: 'A', city: 'HCM' },
          items: {
            create: {
              id: ulid(),
              variantId: variant.id,
              productTitleSnapshot: 'Test Product',
              variantAttributesSnapshot: {},
              unitPriceAmount: 100_000n,
              quantity: 2,
              lineTotalAmount: 200_000n,
              currency: 'VND',
            },
          },
        },
      });
      const groups: ['ESCROW_IN' | 'REFUND', number][] = [['ESCROW_IN', 1]];
      if (i < refunded) groups.push(['REFUND', -1]);
      for (const [entryType, sign] of groups) {
        const txnGroupId = ulid();
        await t.db.ledgerEntry.createMany({
          data: [
            { account: 'CUSTOMER' as const, amount: BigInt(-sign * PAID) },
            { account: 'PLATFORM_ESCROW' as const, amount: BigInt(sign * PAID) },
          ].map((entry) => ({
            ...entry,
            id: ulid(),
            txnGroupId,
            entryType,
            currency: 'VND' as const,
            orderId,
            subOrderId,
          })),
        });
      }
      if (i < refunded) {
        refunds.push(
          await t.db.refund.create({
            data: {
              id: ulid(),
              subOrderId,
              paymentId: payment.id,
              amount: BigInt(PAID),
              currency: 'VND',
              status: 'PENDING',
              reason: 'Customer complaint',
              requestedById: customer.id,
            },
          }),
        );
      }
    }
    const [refund] = refunds;
    if (!refund) throw new Error('fixture without a refund');
    return { orderId, customer, payment, paymentIntent, refunds, refund };
  }

  const stripe = (payload: string, signature?: string) =>
    t.app.inject({
      method: 'POST',
      url: '/v1/payments/webhook/stripe',
      headers: {
        'content-type': 'application/json',
        'stripe-signature':
          signature ?? Stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_SECRET }),
      },
      payload,
    });

  const refundRow = (id: string) => t.db.refund.findUniqueOrThrow({ where: { id } });
  const paymentRow = (id: string) => t.db.payment.findUniqueOrThrow({ where: { id } });
  const ledger = (orderId: string) =>
    t.db.ledgerEntry.findMany({ where: { orderId }, orderBy: { id: 'asc' } });

  /** Everything a refund report may touch, to prove a request wrote nothing. */
  async function snapshot(order: { orderId: string; payment: { id: string } }) {
    return {
      refunds: await t.db.refund.findMany({ orderBy: { id: 'asc' } }),
      payment: await paymentRow(order.payment.id),
      ledger: await ledger(order.orderId),
      order: await t.db.order.findUniqueOrThrow({ where: { id: order.orderId } }),
      subOrders: await t.db.subOrder.findMany({ orderBy: { id: 'asc' } }),
      outbox: await t.db.outboxEvent.count(),
    };
  }

  it('refund.updated succeeded → Refund SUCCEEDED + provider id, Payment REFUNDED, ledger untouched; replay is a no-op', async () => {
    const order = await refundedOrder();
    const ledgerBefore = await ledger(order.orderId);
    const payload = refundEvent('refund.updated', order.paymentIntent, {
      refundId: order.refund.id,
    });

    const res = await stripe(payload);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });

    expect(await refundRow(order.refund.id)).toMatchObject({
      status: 'SUCCEEDED',
      providerRefundId: 're_test_1',
    });
    expect((await paymentRow(order.payment.id)).status).toBe('REFUNDED');
    // D12: the money moved in the ledger when the refund was created — not here.
    expect(await ledger(order.orderId)).toEqual(ledgerBefore);
    // T11.2: the buyer is emailed through outbox `refund.succeeded` (once, also on replay).
    const succeeded = () => t.db.outboxEvent.findMany({ where: { eventType: 'refund.succeeded' } });
    expect((await succeeded()).map((e) => e.payload)).toEqual([
      { refundId: order.refund.id, orderId: order.orderId, subOrderId: order.refund.subOrderId },
    ]);

    const settled = await snapshot(order);
    expect((await stripe(payload)).statusCode).toBe(200);
    expect(await snapshot(order)).toEqual(settled);
    expect(await succeeded()).toHaveLength(1);
  });

  it('charge.refund.updated: the payment stays CONFIRMED until every sub-order refund has succeeded', async () => {
    const order = await refundedOrder({ subOrders: 2 });
    const [first, second] = order.refunds;
    if (!first || !second) throw new Error('two refunds expected');

    const one = refundEvent('charge.refund.updated', order.paymentIntent, {
      refundId: first.id,
      providerRefundId: 're_a',
    });
    expect((await stripe(one)).statusCode).toBe(200);
    expect((await refundRow(first.id)).status).toBe('SUCCEEDED');
    expect((await refundRow(second.id)).status).toBe('PENDING');
    expect((await paymentRow(order.payment.id)).status).toBe('CONFIRMED');

    const two = refundEvent('charge.refund.updated', order.paymentIntent, {
      refundId: second.id,
      providerRefundId: 're_b',
    });
    expect((await stripe(two)).statusCode).toBe(200);
    expect((await refundRow(second.id)).status).toBe('SUCCEEDED');
    expect((await paymentRow(order.payment.id)).status).toBe('REFUNDED');
  });

  it('keeps the payment CONFIRMED while another sub-order of the order is not refunded', async () => {
    const order = await refundedOrder({ subOrders: 2, refunded: 1 });
    const payload = refundEvent('refund.updated', order.paymentIntent, {
      refundId: order.refund.id,
    });
    expect((await stripe(payload)).statusCode).toBe(200);
    expect((await refundRow(order.refund.id)).status).toBe('SUCCEEDED');
    expect((await paymentRow(order.payment.id)).status).toBe('CONFIRMED');
  });

  it('an order-level refund of a duplicate payment: that payment becomes REFUNDED although a sub-order is still open; the sale payment stays CONFIRMED', async () => {
    const order = await refundedOrder({ subOrders: 2, refunded: 1 });
    const duplicate = await t.db.payment.create({
      data: {
        id: ulid(),
        orderId: order.orderId,
        provider: 'STRIPE',
        status: 'CONFIRMED',
        attemptNo: 2,
        amount: BigInt(PAID * 2),
        currency: 'VND',
        providerTxnId: 'pi_duplicate',
      },
    });
    const refund = await t.db.refund.create({
      data: {
        id: ulid(),
        orderId: order.orderId,
        paymentId: duplicate.id,
        amount: duplicate.amount,
        currency: 'VND',
        status: 'PENDING',
        reason: 'duplicate payment',
        requestedById: order.customer.id,
      },
    });
    const payload = refundEvent('refund.updated', 'pi_duplicate', {
      refundId: refund.id,
      amount: PAID * 2,
      providerRefundId: 're_duplicate',
    });

    expect((await stripe(payload)).statusCode).toBe(200);

    expect(await refundRow(refund.id)).toMatchObject({
      status: 'SUCCEEDED',
      providerRefundId: 're_duplicate',
    });
    // It pays for no sub-order, so the open sub-order does not hold it back …
    expect((await paymentRow(duplicate.id)).status).toBe('REFUNDED');
    // … while the sale payment keeps the sub-order rule.
    expect((await paymentRow(order.payment.id)).status).toBe('CONFIRMED');
  });

  it('refund.failed → Refund FAILED (ledger + payment untouched); a later success report changes nothing; an admin can retry', async () => {
    const order = await refundedOrder();
    const ledgerBefore = await ledger(order.orderId);
    const failed = refundEvent('refund.failed', order.paymentIntent, {
      refundId: order.refund.id,
      status: 'failed',
      failureReason: 'expired_or_canceled_card',
    });

    expect((await stripe(failed)).statusCode).toBe(200);
    expect(await refundRow(order.refund.id)).toMatchObject({
      status: 'FAILED',
      providerRefundId: 're_test_1',
    });
    expect((await paymentRow(order.payment.id)).status).toBe('CONFIRMED');
    expect(await ledger(order.orderId)).toEqual(ledgerBefore);

    // A FAILED refund is final for this row: a stale / replayed success must not revive it.
    const stale = refundEvent('refund.updated', order.paymentIntent, {
      refundId: order.refund.id,
    });
    expect((await stripe(stale)).statusCode).toBe(200);
    expect((await refundRow(order.refund.id)).status).toBe('FAILED');
    expect((await paymentRow(order.payment.id)).status).toBe('CONFIRMED');

    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const retry = await t.app.inject({
      method: 'POST',
      url: `/v1/platform/refunds/${order.refund.id}/retry`,
      headers: { ...(await t.authHeader(admin)), 'idempotency-key': ulid() },
    });
    expect(retry.statusCode).toBe(201);
    expect(retry.json<{ status: string }>().status).toBe('PENDING');
  });

  it('a pending report only records the provider refund id; the success that follows settles it', async () => {
    const order = await refundedOrder();
    const pending = refundEvent('refund.updated', order.paymentIntent, {
      refundId: order.refund.id,
      status: 'pending',
    });
    expect((await stripe(pending)).statusCode).toBe(200);
    expect(await refundRow(order.refund.id)).toMatchObject({
      status: 'PENDING',
      providerRefundId: 're_test_1',
    });
    expect((await paymentRow(order.payment.id)).status).toBe('CONFIRMED');

    const succeeded = refundEvent('refund.updated', order.paymentIntent, {
      refundId: order.refund.id,
    });
    expect((await stripe(succeeded)).statusCode).toBe(200);
    expect((await refundRow(order.refund.id)).status).toBe('SUCCEEDED');

    // Events can arrive out of order: the older "pending" must not undo the result.
    expect((await stripe(pending)).statusCode).toBe(200);
    expect((await refundRow(order.refund.id)).status).toBe('SUCCEEDED');
    expect((await paymentRow(order.payment.id)).status).toBe('REFUNDED');
  });

  it('a failure reported after success is not applied (logged for manual reconciliation)', async () => {
    const order = await refundedOrder();
    const ok = refundEvent('refund.updated', order.paymentIntent, { refundId: order.refund.id });
    expect((await stripe(ok)).statusCode).toBe(200);
    const settled = await snapshot(order);

    const failed = refundEvent('refund.failed', order.paymentIntent, {
      refundId: order.refund.id,
      status: 'failed',
    });
    expect((await stripe(failed)).statusCode).toBe(200);
    expect(await snapshot(order)).toEqual(settled);
  });

  it('acknowledges (200) but writes nothing for a report that is not about one of our refunds', async () => {
    const order = await refundedOrder();
    const vnpay = await refundedOrder({ provider: 'VNPAY' });
    const before = await snapshot(order);
    const reports = [
      // Unknown refund id, and a refund made outside the platform (no metadata).
      refundEvent('refund.updated', order.paymentIntent, { refundId: ulid() }),
      refundEvent('refund.updated', order.paymentIntent, { refundId: null }),
      // Our id, but another amount / currency / PaymentIntent.
      refundEvent('refund.updated', order.paymentIntent, {
        refundId: order.refund.id,
        amount: PAID - 1,
      }),
      refundEvent('refund.updated', order.paymentIntent, {
        refundId: order.refund.id,
        currency: 'usd',
      }),
      refundEvent('refund.updated', order.paymentIntent, {
        refundId: order.refund.id,
        paymentIntent: 'pi_someone_else',
      }),
      // A refund of a VNPay payment can never be settled by Stripe.
      refundEvent('refund.updated', vnpay.paymentIntent, { refundId: vnpay.refund.id }),
      // Not a state change we act on.
      refundEvent('refund.created', order.paymentIntent, { refundId: order.refund.id }),
    ];
    for (const payload of reports) {
      const res = await stripe(payload);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });
    }
    expect(await snapshot(order)).toEqual(before);
    expect((await refundRow(vnpay.refund.id)).status).toBe('PENDING');
  });

  it('rejects a report for another provider refund id than the one already recorded', async () => {
    const order = await refundedOrder();
    await t.db.refund.update({
      where: { id: order.refund.id },
      data: { providerRefundId: 're_recorded' },
    });
    const before = await snapshot(order);
    const other = refundEvent('refund.updated', order.paymentIntent, {
      refundId: order.refund.id,
      providerRefundId: 're_other',
    });
    expect((await stripe(other)).statusCode).toBe(200);
    expect(await snapshot(order)).toEqual(before);

    const same = refundEvent('refund.updated', order.paymentIntent, {
      refundId: order.refund.id,
      providerRefundId: 're_recorded',
    });
    expect((await stripe(same)).statusCode).toBe(200);
    expect((await refundRow(order.refund.id)).status).toBe('SUCCEEDED');
  });

  it('answers 400 and writes nothing for a forged signature', async () => {
    const order = await refundedOrder();
    const before = await snapshot(order);
    const payload = refundEvent('refund.updated', order.paymentIntent, {
      refundId: order.refund.id,
    });
    const forged = Stripe.webhooks.generateTestHeaderString({ payload, secret: 'whsec_wrong' });

    const res = await stripe(payload, forged);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ errorCode: 'payment.error.signature-invalid' });
    expect(await snapshot(order)).toEqual(before);
  });

  it('concurrent deliveries of sibling refunds serialise on the order: both settle, payment REFUNDED once', async () => {
    const order = await refundedOrder({ subOrders: 2 });
    const payloads = order.refunds.flatMap((refund, i) => {
      const payload = refundEvent('refund.updated', order.paymentIntent, {
        refundId: refund.id,
        providerRefundId: `re_${i}`,
      });
      return [payload, payload]; // each delivered twice at once (Stripe retries overlap)
    });

    const responses = await Promise.all(payloads.map((payload) => stripe(payload)));

    expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
    for (const [i, refund] of order.refunds.entries()) {
      expect(await refundRow(refund.id)).toMatchObject({
        status: 'SUCCEEDED',
        providerRefundId: `re_${i}`,
      });
    }
    expect((await paymentRow(order.payment.id)).status).toBe('REFUNDED');
  });
});
