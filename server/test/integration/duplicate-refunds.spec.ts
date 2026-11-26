import { buildSignData, hmacSha512 } from '@repo/payments';
import { monotonicFactory } from 'ulid';
import { IDEMPOTENT_REPLAYED_HEADER } from '../../src/common/idempotency/idempotency.interceptor';
import {
  type TestApp,
  createTestApp,
  makeAddress,
  makePlatformSettings,
  makeProduct,
  makeShippingMethod,
  makeUser,
  makeVendor,
} from '../support';

const ulid = monotonicFactory();

const TMN = 'TESTTMN1';
const VNPAY_SECRET = 'test-vnpay-hash-secret';

interface ErrorBody {
  errorCode: string;
  params: Record<string, unknown>;
}

interface MoneyBody {
  amount: number;
  currency: string;
}

interface OrderBody {
  id: string;
  grandTotal: MoneyBody;
  subOrders: { id: string; total: MoneyBody }[];
}

interface RefundBody {
  id: string;
  subOrderId: string | null;
  paymentId: string;
  amount: MoneyBody;
  status: string;
  reason: string;
  requestedById: string;
}

interface DuplicateBody {
  id: string;
  orderId: string;
  attemptNo: number;
  provider: string;
  amount: MoneyBody;
  providerTxnId: string | null;
  confirmedAt: string;
}

interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Signed VNPay IPN query (amount in đồng; `vnp_Amount` = ×100). */
function vnpayQuery(
  paymentId: string,
  amount: number,
  options: { responseCode?: string; txnNo?: string } = {},
): string {
  const code = options.responseCode ?? '00';
  const data = buildSignData({
    vnp_TmnCode: TMN,
    vnp_TxnRef: paymentId,
    vnp_Amount: String(amount * 100),
    vnp_ResponseCode: code,
    vnp_TransactionStatus: code === '00' ? '00' : '02',
    vnp_TransactionNo: options.txnNo ?? '14000001',
    vnp_BankCode: 'NCB',
    vnp_PayDate: '20261126100000',
  });
  return `${data}&vnp_SecureHash=${hmacSha512(VNPAY_SECRET, data)}`;
}

// Order-level refunds of duplicate payments (plan 2026-11-26 T8.4 / H6). Every duplicate here is
// produced by the real flow — checkout, payment retry and signed VNPay IPNs — so the tests cover
// the "manual review" bookkeeping of `PaymentConfirmationService` together with the refund.
describe('duplicate payment refunds API (Testcontainers)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());

  beforeEach(async () => {
    await t.reset();
    await makePlatformSettings(t.db, { commissionBps: 1000 });
  });

  const admin = () => makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });

  const ipn = async (query: string) => {
    const res = await t.app.inject({ method: 'GET', url: `/v1/payments/webhook/vnpay?${query}` });
    expect(res.json()).toMatchObject({ RspCode: '00' });
  };

  async function shop(price: number, shipping: number) {
    const { vendor } = await makeVendor(t.db);
    const product = await makeProduct(t.db, {
      vendorId: vendor.id,
      price,
      variants: [{ stockOnHand: 10 }],
    });
    const method = await makeShippingMethod(t.db, { vendorId: vendor.id, price: shipping });
    const variant = product.variants[0];
    if (!variant) throw new Error('no variant');
    return { vendor, variant, method };
  }

  /**
   * A two-vendor VNPay order with two attempts: attempt 1 is failed by the gateway, the customer
   * retries (attempt 2, PENDING). Nothing is paid yet.
   */
  async function orderWithTwoAttempts() {
    const buyer = await makeUser(t.db);
    const address = await makeAddress(t.db, { userId: buyer.id, isDefault: true });
    const headers = await t.authHeader(buyer);
    const a = await shop(100_000, 30_000);
    const b = await shop(55_000, 20_000);
    const checkout = await t.app.inject({
      method: 'POST',
      url: '/v1/orders/checkout',
      headers: { ...headers, 'idempotency-key': ulid() },
      payload: {
        items: [
          { variantId: a.variant.id, quantity: 2 },
          { variantId: b.variant.id, quantity: 1 },
        ],
        addressId: address.id,
        shippingMethodIds: [a.method.id, b.method.id],
        provider: 'VNPAY',
      },
    });
    expect(checkout.statusCode).toBe(201);
    const order = checkout.json<OrderBody>();
    const total = order.grandTotal.amount;
    const first = await t.db.payment.findFirstOrThrow({ where: { orderId: order.id } });
    await ipn(vnpayQuery(first.id, total, { responseCode: '24' }));
    const retry = await t.app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/payments`,
      headers: { ...headers, 'idempotency-key': ulid() },
      payload: {},
    });
    expect(retry.statusCode).toBe(201);
    const second = await t.db.payment.findFirstOrThrow({
      where: { orderId: order.id, attemptNo: 2 },
    });
    return { buyer, headers, order, total, first, second, shops: [a, b] };
  }

  /**
   * The customer paid twice: the late confirmation of attempt 1 pays the order (PAID), the
   * confirmation of attempt 2 is the duplicate — CONFIRMED, held in the order's escrow under an
   * order-level `ESCROW_IN` group ("manual review").
   */
  async function paidTwice() {
    const ctx = await orderWithTwoAttempts();
    await ipn(vnpayQuery(ctx.first.id, ctx.total, { txnNo: 'sale-txn' }));
    await ipn(vnpayQuery(ctx.second.id, ctx.total, { txnNo: 'duplicate-txn' }));
    return { ...ctx, sale: ctx.first, duplicate: ctx.second };
  }

  const refundDuplicate = async (
    user: { id: string },
    paymentId: string,
    key: string = ulid(),
    reason = 'Customer paid twice',
  ) =>
    t.app.inject({
      method: 'POST',
      url: `/v1/platform/payments/${paymentId}/refund-duplicate`,
      headers: { ...(await t.authHeader(user)), 'idempotency-key': key },
      payload: { reason },
    });

  const listDuplicates = async (user: { id: string }, qs = '') =>
    t.app.inject({
      method: 'GET',
      url: `/v1/platform/payments/duplicates${qs}`,
      headers: await t.authHeader(user),
    });

  const refundSubOrder = async (user: { id: string }, subOrderId: string) =>
    t.app.inject({
      method: 'POST',
      url: `/v1/platform/sub-orders/${subOrderId}/refund`,
      headers: { ...(await t.authHeader(user)), 'idempotency-key': ulid() },
      payload: { reason: 'Damaged' },
    });

  const retryRefund = async (user: { id: string }, refundId: string) =>
    t.app.inject({
      method: 'POST',
      url: `/v1/platform/refunds/${refundId}/retry`,
      headers: { ...(await t.authHeader(user)), 'idempotency-key': ulid() },
    });

  const escrowBalance = async (orderId: string): Promise<bigint> => {
    const agg = await t.db.ledgerEntry.aggregate({
      where: { orderId, account: 'PLATFORM_ESCROW' },
      _sum: { amount: true },
    });
    return agg._sum.amount ?? 0n;
  };

  /** Every ledger group of the order sums to 0; returns the groups. */
  async function ledgerGroups(orderId: string) {
    const entries = await t.db.ledgerEntry.findMany({ where: { orderId }, orderBy: { id: 'asc' } });
    const groups = new Map<string, typeof entries>();
    for (const e of entries) groups.set(e.txnGroupId, [...(groups.get(e.txnGroupId) ?? []), e]);
    for (const group of groups.values()) {
      expect(group.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
    }
    return [...groups.values()];
  }

  const refundEvents = async (orderId: string) =>
    (
      await t.db.outboxEvent.findMany({
        where: { aggregateId: orderId, eventType: 'refund.requested' },
        orderBy: { id: 'asc' },
      })
    ).map((e) => e.payload);

  it('lists the duplicate payment (not the sale payment) for staff and admins', async () => {
    const { order, total, duplicate } = await paidTwice();
    // An ordinary paid order of someone else has no duplicate.
    const other = await orderWithTwoAttempts();
    await ipn(vnpayQuery(other.second.id, other.total));

    const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
    const res = await listDuplicates(staff);
    expect(res.statusCode).toBe(200);
    const page = res.json<Page<DuplicateBody>>();
    expect(page.nextCursor).toBeNull();
    expect(page.items).toEqual([
      {
        id: duplicate.id,
        orderId: order.id,
        attemptNo: 2,
        provider: 'VNPAY',
        amount: { amount: total, currency: 'VND' },
        providerTxnId: 'duplicate-txn',
        confirmedAt: expect.any(String) as string,
      },
    ]);
    expect((await listDuplicates(await admin())).json<Page<DuplicateBody>>().items).toHaveLength(1);
    expect((await listDuplicates(await makeUser(t.db))).statusCode).toBe(403);
  });

  it('pages the list newest first', async () => {
    const older = await paidTwice();
    const newer = await paidTwice();
    const a = await admin();

    const page1 = (await listDuplicates(a, '?limit=1')).json<Page<DuplicateBody>>();
    expect(page1.items.map((p) => p.id)).toEqual([newer.duplicate.id]);
    expect(page1.nextCursor).toBe(newer.duplicate.id);
    const page2 = (await listDuplicates(a, `?limit=1&cursor=${page1.nextCursor}`)).json<
      Page<DuplicateBody>
    >();
    expect(page2.items.map((p) => p.id)).toEqual([older.duplicate.id]);
    expect(page2.nextCursor).toBeNull();
  });

  it('refunds the duplicate: order-level Refund, zero-sum escrow → customer ledger, outbox; the sale is untouched', async () => {
    const { order, total, sale, duplicate, shops } = await paidTwice();
    expect(await escrowBalance(order.id)).toBe(BigInt(2 * total));
    const a = await admin();

    const res = await refundDuplicate(a, duplicate.id);
    expect(res.statusCode).toBe(201);
    const body = res.json<RefundBody>();
    expect(body).toMatchObject({
      subOrderId: null,
      paymentId: duplicate.id,
      amount: { amount: total, currency: 'VND' },
      status: 'PENDING',
      reason: 'Customer paid twice',
      requestedById: a.id,
    });
    expect(await t.db.refund.findMany()).toMatchObject([
      { id: body.id, orderId: order.id, subOrderId: null, amount: BigInt(total) },
    ]);

    // Ledger: one more group — the mirror of the order-level escrow IN — and every group sums to 0.
    const groups = await ledgerGroups(order.id);
    expect(groups).toHaveLength(4);
    const refundGroup = groups.find((g) => g[0]?.entryType === 'REFUND');
    expect(
      refundGroup?.map((e) => [e.account, Number(e.amount), e.subOrderId, e.vendorId]).sort(),
    ).toEqual(
      [
        ['CUSTOMER', total, null, null],
        ['PLATFORM_ESCROW', -total, null, null],
      ].sort(),
    );
    // Escrow holds exactly the sale again.
    expect(await escrowBalance(order.id)).toBe(BigInt(total));

    expect(await refundEvents(order.id)).toEqual([
      { refundId: body.id, orderId: order.id, subOrderId: null },
    ]);

    // No sub-order, stock, order status or payment status change (the worker settles the payment).
    const dbOrder = await t.db.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { subOrders: true, payments: { orderBy: { attemptNo: 'asc' } } },
    });
    expect(dbOrder.status).toBe('PAID');
    expect(dbOrder.subOrders.map((so) => so.status)).toEqual(['PAID', 'PAID']);
    expect(dbOrder.payments.map((p) => [p.id, p.status])).toEqual([
      [sale.id, 'CONFIRMED'],
      [duplicate.id, 'CONFIRMED'],
    ]);
    const stock = await t.db.productVariant.findUniqueOrThrow({
      where: { id: shops[0]?.variant.id ?? '' },
    });
    expect([stock.stockOnHand, stock.stockReserved]).toEqual([8, 0]);

    // The console: gone from "duplicates", present in the refunds list and the order detail.
    expect((await listDuplicates(a)).json<Page<DuplicateBody>>().items).toEqual([]);
    const headers = await t.authHeader(a);
    const refunds = (
      await t.app.inject({ method: 'GET', url: '/v1/platform/refunds', headers })
    ).json<Page<RefundBody & { orderId: string; vendorId: string | null }>>();
    expect(refunds.items).toMatchObject([
      { id: body.id, subOrderId: null, orderId: order.id, vendorId: null },
    ]);
    const detail = await t.app.inject({
      method: 'GET',
      url: `/v1/platform/orders/${order.id}`,
      headers,
    });
    expect(detail.statusCode).toBe(200);
    expect(detail.json<{ refunds: RefundBody[] }>().refunds).toMatchObject([
      { id: body.id, subOrderId: null, paymentId: duplicate.id },
    ]);
  });

  it('the order escrow is back to 0 once the duplicate and every sub-order are refunded', async () => {
    const { order, total, sale, duplicate } = await paidTwice();
    const a = await admin();
    expect((await refundDuplicate(a, duplicate.id)).statusCode).toBe(201);

    // Sub-order refunds still go against the sale payment, never the (CONFIRMED) duplicate.
    for (const so of order.subOrders) {
      const res = await refundSubOrder(a, so.id);
      expect(res.statusCode).toBe(201);
      expect(res.json<RefundBody>()).toMatchObject({ subOrderId: so.id, paymentId: sale.id });
    }

    expect(await escrowBalance(order.id)).toBe(0n);
    const groups = await ledgerGroups(order.id);
    // 2 sale escrow-IN + 1 order-level escrow-IN, and their three REFUND mirrors.
    expect(groups).toHaveLength(6);
    const customer = groups
      .flat()
      .filter((e) => e.account === 'CUSTOMER')
      .reduce((sum, e) => sum + e.amount, 0n);
    expect(customer).toBe(0n);
    expect((await t.db.refund.aggregate({ _sum: { amount: true } }))._sum.amount).toBe(
      BigInt(2 * total),
    );
    expect((await t.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'REFUNDED',
    );
  });

  it('refuses a payment that is not a duplicate, or not CONFIRMED (409)', async () => {
    const { sale, duplicate } = await paidTwice();
    const a = await admin();

    // The payment the order was sold against.
    const saleRes = await refundDuplicate(a, sale.id);
    expect(saleRes.statusCode).toBe(409);
    expect(saleRes.json<ErrorBody>()).toEqual({
      errorCode: 'refund.error.not-refundable',
      params: { paymentId: sale.id, reason: 'not-duplicate' },
    });

    // The only payment of an ordinary paid order; its superseded attempt is not CONFIRMED.
    const single = await orderWithTwoAttempts();
    await ipn(vnpayQuery(single.second.id, single.total));
    const only = await refundDuplicate(a, single.second.id);
    expect(only.statusCode).toBe(409);
    expect(only.json<ErrorBody>().params).toEqual({
      paymentId: single.second.id,
      reason: 'not-duplicate',
    });
    const failed = await refundDuplicate(a, single.first.id);
    expect(failed.statusCode).toBe(409);
    expect(failed.json<ErrorBody>().params).toEqual({
      paymentId: single.first.id,
      reason: 'payment-not-confirmed',
    });

    // A CONFIRMED second payment whose money is NOT held in escrow is not refundable either.
    await t.db.ledgerEntry.deleteMany({ where: { subOrderId: null } });
    const notHeld = await refundDuplicate(a, duplicate.id);
    expect(notHeld.statusCode).toBe(409);
    expect(notHeld.json<ErrorBody>().params['reason']).toBe('not-duplicate');

    expect(await t.db.refund.count()).toBe(0);
    expect(await t.db.outboxEvent.count({ where: { eventType: 'refund.requested' } })).toBe(0);
  });

  it('a second refund of the same payment → 409; the same idempotency key replays', async () => {
    const { order, duplicate } = await paidTwice();
    const a = await admin();
    const key = ulid();
    const first = await refundDuplicate(a, duplicate.id, key);
    expect(first.statusCode).toBe(201);

    const replay = await refundDuplicate(a, duplicate.id, key);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers[IDEMPOTENT_REPLAYED_HEADER]).toBe('true');
    expect(replay.json<RefundBody>().id).toBe(first.json<RefundBody>().id);

    const again = await refundDuplicate(a, duplicate.id);
    expect(again.statusCode).toBe(409);
    expect(again.json<ErrorBody>()).toEqual({
      errorCode: 'refund.error.not-refundable',
      params: { paymentId: duplicate.id, reason: 'duplicate-refund-exists' },
    });

    expect(await t.db.refund.count()).toBe(1);
    expect(await t.db.ledgerEntry.count({ where: { entryType: 'REFUND' } })).toBe(2);
    expect(await refundEvents(order.id)).toHaveLength(1);
  });

  it('lets exactly one of two concurrent refunds win', async () => {
    const { order, total, duplicate } = await paidTwice();
    const [a1, a2] = [await admin(), await admin()];
    const results = await Promise.all([
      refundDuplicate(a1, duplicate.id),
      refundDuplicate(a2, duplicate.id),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await t.db.refund.count()).toBe(1);
    expect(await escrowBalance(order.id)).toBe(BigInt(total));
    expect(await refundEvents(order.id)).toHaveLength(1);
  });

  it('authorisation: STAFF and customers 403, own order 403, unknown payment 404', async () => {
    const { buyer, duplicate } = await paidTwice();
    const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
    expect((await refundDuplicate(staff, duplicate.id)).statusCode).toBe(403);
    expect((await refundDuplicate(await makeUser(t.db), duplicate.id)).statusCode).toBe(403);

    // Staff are also customers: nobody refunds their own payment.
    await t.db.userRole.create({ data: { id: ulid(), userId: buyer.id, role: 'PLATFORM_ADMIN' } });
    const self = await refundDuplicate(buyer, duplicate.id);
    expect(self.statusCode).toBe(403);
    expect(self.json<ErrorBody>().errorCode).toBe('common.error.forbidden');

    const unknown = await refundDuplicate(await admin(), ulid());
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json<ErrorBody>().errorCode).toBe('common.error.not-found');

    const noKey = await t.app.inject({
      method: 'POST',
      url: `/v1/platform/payments/${duplicate.id}/refund-duplicate`,
      headers: await t.authHeader(await admin()),
      payload: { reason: 'x' },
    });
    expect(noKey.statusCode).toBe(400);
    expect(await t.db.refund.count()).toBe(0);
  });

  it('a second late payment of a CANCELLED order is a duplicate and nets the escrow to 0', async () => {
    const { headers, order, total, first, second } = await orderWithTwoAttempts();
    const cancel = await t.app.inject({
      method: 'POST',
      url: `/v1/orders/${order.id}/cancel`,
      headers: { ...headers, 'idempotency-key': ulid() },
    });
    expect(cancel.statusCode).toBe(200);
    // Both attempts are paid after the cancellation: the first is refunded per sub-order by the
    // confirmation itself, the second goes to manual review.
    await ipn(vnpayQuery(first.id, total, { txnNo: 'late-1' }));
    await ipn(vnpayQuery(second.id, total, { txnNo: 'late-2' }));
    expect(await t.db.refund.count({ where: { paymentId: first.id } })).toBe(2);
    expect(await escrowBalance(order.id)).toBe(BigInt(total));

    const a = await admin();
    expect((await listDuplicates(a)).json<Page<DuplicateBody>>().items.map((p) => p.id)).toEqual([
      second.id,
    ]);
    expect((await refundDuplicate(a, first.id)).json<ErrorBody>().params['reason']).toBe(
      'not-duplicate',
    );
    const res = await refundDuplicate(a, second.id);
    expect(res.statusCode).toBe(201);
    expect(res.json<RefundBody>()).toMatchObject({ subOrderId: null, paymentId: second.id });

    expect(await escrowBalance(order.id)).toBe(0n);
    await ledgerGroups(order.id);
    expect((await t.db.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'CANCELLED',
    );
  });

  it('the late payment of an OLDER attempt is the duplicate: confirmation order, not attempt number', async () => {
    const { order, total, first, second } = await orderWithTwoAttempts();
    // The retry (attempt 2) pays the order; the customer then also pays the superseded attempt 1.
    await ipn(vnpayQuery(second.id, total, { txnNo: 'sale-txn' }));
    await ipn(vnpayQuery(first.id, total, { txnNo: 'late-txn' }));
    expect(await escrowBalance(order.id)).toBe(BigInt(2 * total));

    const a = await admin();
    expect((await listDuplicates(a)).json<Page<DuplicateBody>>().items).toMatchObject([
      { id: first.id, attemptNo: 1, providerTxnId: 'late-txn' },
    ]);
    const sale = await refundDuplicate(a, second.id);
    expect(sale.statusCode).toBe(409);
    expect(sale.json<ErrorBody>().params).toEqual({
      paymentId: second.id,
      reason: 'not-duplicate',
    });

    const res = await refundDuplicate(a, first.id);
    expect(res.statusCode).toBe(201);
    expect(res.json<RefundBody>()).toMatchObject({ subOrderId: null, paymentId: first.id });
    expect(await escrowBalance(order.id)).toBe(BigInt(total));
  });

  it('stays refundable after the whole sale was refunded and the sale payment is REFUNDED', async () => {
    const { order, total, sale, duplicate } = await paidTwice();
    const a = await admin();
    for (const so of order.subOrders) {
      const res = await refundSubOrder(a, so.id);
      expect(res.statusCode).toBe(201);
      expect(res.json<RefundBody>().paymentId).toBe(sale.id);
    }
    // Settled as the worker does: refunds SUCCEEDED, the sale payment REFUNDED — the duplicate is
    // now the order's only CONFIRMED payment, and must not be mistaken for the sale payment.
    await t.db.refund.updateMany({ where: { paymentId: sale.id }, data: { status: 'SUCCEEDED' } });
    await t.db.payment.update({ where: { id: sale.id }, data: { status: 'REFUNDED' } });
    expect(await escrowBalance(order.id)).toBe(BigInt(total));

    expect((await listDuplicates(a)).json<Page<DuplicateBody>>().items.map((p) => p.id)).toEqual([
      duplicate.id,
    ]);
    const refunded = await refundDuplicate(a, sale.id);
    expect(refunded.statusCode).toBe(409);
    expect(refunded.json<ErrorBody>().params['reason']).toBe('payment-not-confirmed');

    const res = await refundDuplicate(a, duplicate.id);
    expect(res.statusCode).toBe(201);
    expect(res.json<RefundBody>()).toMatchObject({
      subOrderId: null,
      paymentId: duplicate.id,
      amount: { amount: total, currency: 'VND' },
    });
    expect(await escrowBalance(order.id)).toBe(0n);
    await ledgerGroups(order.id);
  });

  describe('retry of a FAILED order-level refund', () => {
    /** The duplicate was refunded and the provider then refused it (as the worker records). */
    async function failedDuplicateRefund() {
      const ctx = await paidTwice();
      const a = await admin();
      const failed = (await refundDuplicate(a, ctx.duplicate.id)).json<RefundBody>();
      await t.db.refund.update({ where: { id: failed.id }, data: { status: 'FAILED' } });
      await t.db.outboxEvent.deleteMany({ where: { eventType: 'refund.requested' } });
      return { ...ctx, a, failed };
    }

    it('creates a new PENDING order-level refund + refund.requested, ledger untouched', async () => {
      const { order, total, duplicate, a, failed } = await failedDuplicateRefund();
      const ledgerBefore = await t.db.ledgerEntry.count();

      // The endpoint itself refuses a second refund of that payment: retry is the way.
      const direct = await refundDuplicate(a, duplicate.id);
      expect(direct.statusCode).toBe(409);
      expect(direct.json<ErrorBody>().params['reason']).toBe('duplicate-refund-exists');
      expect((await listDuplicates(a)).json<Page<DuplicateBody>>().items).toEqual([]);

      const res = await retryRefund(a, failed.id);
      expect(res.statusCode).toBe(201);
      const body = res.json<RefundBody>();
      expect(body.id).not.toBe(failed.id);
      expect(body).toMatchObject({
        subOrderId: null,
        paymentId: duplicate.id,
        amount: { amount: total, currency: 'VND' },
        status: 'PENDING',
        requestedById: a.id,
      });
      expect(body.reason).toContain(failed.id);
      expect((await t.db.refund.findUniqueOrThrow({ where: { id: body.id } })).orderId).toBe(
        order.id,
      );
      expect(await refundEvents(order.id)).toEqual([
        { refundId: body.id, orderId: order.id, subOrderId: null },
      ]);
      expect(await t.db.ledgerEntry.count()).toBe(ledgerBefore);
      expect(await escrowBalance(order.id)).toBe(BigInt(total));
    });

    it('refuses a PENDING / SUCCEEDED one, one already retried, own order and STAFF', async () => {
      const { buyer, duplicate, a, failed } = await failedDuplicateRefund();
      const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
      expect((await retryRefund(staff, failed.id)).statusCode).toBe(403);
      const customerAdmin = await t.db.userRole.create({
        data: { id: ulid(), userId: buyer.id, role: 'PLATFORM_ADMIN' },
      });
      expect((await retryRefund({ id: customerAdmin.userId }, failed.id)).statusCode).toBe(403);

      const first = (await retryRefund(a, failed.id)).json<RefundBody>();
      const again = await retryRefund(a, failed.id);
      expect(again.statusCode).toBe(409);
      expect(again.json<ErrorBody>()).toEqual({
        errorCode: 'refund.error.not-refundable',
        params: { paymentId: duplicate.id, reason: 'duplicate-refund-exists' },
      });
      const pending = await retryRefund(a, first.id);
      expect(pending.statusCode).toBe(409);
      expect(pending.json<ErrorBody>().params).toEqual({
        paymentId: duplicate.id,
        reason: 'refund-not-failed',
      });

      // Settled by the worker: Refund SUCCEEDED + Payment REFUNDED.
      await t.db.refund.update({ where: { id: first.id }, data: { status: 'SUCCEEDED' } });
      await t.db.payment.update({ where: { id: duplicate.id }, data: { status: 'REFUNDED' } });
      const settled = await retryRefund(a, failed.id);
      expect(settled.statusCode).toBe(409);
      expect(settled.json<ErrorBody>().params['reason']).toBe('payment-not-confirmed');
      expect(await t.db.refund.count()).toBe(2);
    });

    it('lets exactly one of two concurrent retries win', async () => {
      const { order, failed } = await failedDuplicateRefund();
      const [a1, a2] = [await admin(), await admin()];
      const results = await Promise.all([retryRefund(a1, failed.id), retryRefund(a2, failed.id)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(await t.db.refund.count({ where: { status: 'PENDING' } })).toBe(1);
      expect(await refundEvents(order.id)).toHaveLength(1);
    });
  });
});
