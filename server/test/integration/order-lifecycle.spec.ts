import { OrderSchema, type SubOrderStatus, VendorSubOrderSchema } from '@repo/core';
import { monotonicFactory } from 'ulid';
import { IDEMPOTENT_REPLAYED_HEADER } from '../../src/common/idempotency/idempotency.interceptor';
import {
  type TestApp,
  createTestApp,
  makePlatformSettings,
  makeProduct,
  makeShippingMethod,
  makeUser,
  makeVendor,
} from '../support';

const ulid = monotonicFactory();

interface ErrorBody {
  errorCode: string;
  params: Record<string, unknown>;
}

const INITIAL_STOCK = 10;
const QTY = 2;
const UNIT = 100_000;
const SHIPPING = 30_000;
const PAID = UNIT * QTY + SHIPPING;

const SNAPSHOT = {
  recipientName: 'Nguyễn Văn A',
  phone: '0901234567',
  line1: '1 Lê Lợi',
  line2: null,
  ward: 'Bến Nghé',
  district: 'Quận 1',
  city: 'Hồ Chí Minh',
  country: 'VN',
};

/**
 * Plan 2026-11-30 T11.2 (G5): the shop rejects a paid sub-order, the buyer cancels one the shop
 * has not accepted — both refund the whole sub-order through the shared D12 refund.
 */
describe('order lifecycle: vendor reject + customer cancel (Testcontainers)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(async () => {
    await t.reset();
    await makePlatformSettings(t.db);
  });

  /**
   * A paid order written straight to the DB: per sub-order one vendor (owner + one staff) and one
   * variant with stock committed, a CONFIRMED payment of Σ paid_i and one escrow-IN group each.
   */
  async function paidOrder(statuses: SubOrderStatus[]) {
    const customer = await makeUser(t.db);
    const orderId = ulid();
    const subs = [];
    for (const status of statuses) {
      const { vendor, owner } = await makeVendor(t.db);
      const staff = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: vendor.id });
      const product = await makeProduct(t.db, {
        vendorId: vendor.id,
        price: UNIT,
        variants: [{ stockOnHand: INITIAL_STOCK - QTY }],
      });
      const method = await makeShippingMethod(t.db, { vendorId: vendor.id });
      const variant = product.variants[0];
      if (!variant) throw new Error('no variant');
      subs.push({ status, vendor, owner, staff, variant, method, id: ulid() });
    }
    const total = PAID * subs.length;
    await t.db.order.create({
      data: {
        id: orderId,
        customerId: customer.id,
        status: 'PAID',
        currency: 'VND',
        itemsTotalAmount: BigInt(UNIT * QTY * subs.length),
        shippingTotalAmount: BigInt(SHIPPING * subs.length),
        grandTotalAmount: BigInt(total),
        idempotencyKey: ulid(),
      },
    });
    for (const s of subs) {
      await t.db.subOrder.create({
        data: {
          id: s.id,
          orderId,
          vendorId: s.vendor.id,
          status: s.status,
          subtotalAmount: BigInt(UNIT * QTY),
          shippingAmount: BigInt(SHIPPING),
          commissionAmount: BigInt((UNIT * QTY) / 10),
          currency: 'VND',
          shippingMethodId: s.method.id,
          shippingAddress: SNAPSHOT,
          paidAt: new Date(),
          items: {
            create: {
              id: ulid(),
              variantId: s.variant.id,
              productTitleSnapshot: 'Test Product',
              variantAttributesSnapshot: {},
              unitPriceAmount: BigInt(UNIT),
              quantity: QTY,
              lineTotalAmount: BigInt(UNIT * QTY),
              currency: 'VND',
            },
          },
        },
      });
    }
    const payment = await t.db.payment.create({
      data: {
        id: ulid(),
        orderId,
        provider: 'STRIPE',
        status: 'CONFIRMED',
        amount: BigInt(total),
        currency: 'VND',
      },
    });
    for (const s of subs) {
      const txnGroupId = ulid();
      await t.db.ledgerEntry.createMany({
        data: [
          { account: 'CUSTOMER' as const, amount: BigInt(-PAID) },
          { account: 'PLATFORM_ESCROW' as const, amount: BigInt(PAID) },
        ].map((e) => ({
          ...e,
          id: ulid(),
          txnGroupId,
          entryType: 'ESCROW_IN' as const,
          currency: 'VND' as const,
          orderId,
          subOrderId: s.id,
        })),
      });
    }
    return { orderId, customer, payment, subs };
  }

  const reject = async (
    user: { id: string },
    subOrderId: string,
    payload: Record<string, unknown> = { reason: 'VENDOR_OUT_OF_STOCK', note: 'hết hàng' },
    key: string = ulid(),
  ) =>
    t.app.inject({
      method: 'POST',
      url: `/v1/vendor/sub-orders/${subOrderId}/reject`,
      headers: { ...(await t.authHeader(user)), 'idempotency-key': key },
      payload,
    });

  const cancel = async (
    user: { id: string },
    orderId: string,
    subOrderId: string,
    payload: Record<string, unknown> = { reason: 'CUSTOMER_CHANGED_MIND' },
    key: string = ulid(),
  ) =>
    t.app.inject({
      method: 'POST',
      url: `/v1/orders/${orderId}/sub-orders/${subOrderId}/cancel`,
      headers: { ...(await t.authHeader(user)), 'idempotency-key': key },
      payload,
    });

  const stockOf = async (variantId: string) =>
    (await t.db.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stockOnHand;

  const escrow = async (orderId: string): Promise<bigint> =>
    (
      await t.db.ledgerEntry.aggregate({
        where: { orderId, account: 'PLATFORM_ESCROW' },
        _sum: { amount: true },
      })
    )._sum.amount ?? 0n;

  /** The D12 bookkeeping every reject / cancel must leave behind. */
  async function expectRefunded(
    order: Awaited<ReturnType<typeof paidOrder>>,
    index: number,
    expected: { reason: string; note: string | null; requestedById: string },
  ) {
    const s = order.subs[index];
    if (!s) throw new Error('no sub-order');
    const row = await t.db.subOrder.findUniqueOrThrow({ where: { id: s.id } });
    expect(row).toMatchObject({
      status: 'REFUNDED',
      refundReason: expected.reason,
      refundNote: expected.note,
    });
    const refunds = await t.db.refund.findMany({ where: { subOrderId: s.id } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      status: 'PENDING',
      amount: BigInt(PAID),
      paymentId: order.payment.id,
      requestedById: expected.requestedById,
      reason: expected.note === null ? expected.reason : `${expected.reason}: ${expected.note}`,
    });
    // Stock back (goods never left the shop).
    expect(await stockOf(s.variant.id)).toBe(INITIAL_STOCK);
    // Ledger: one zero-sum REFUND group escrow → customer.
    const ledger = await t.db.ledgerEntry.findMany({
      where: { subOrderId: s.id, entryType: 'REFUND' },
    });
    expect(ledger.map((e) => [e.account, e.amount]).sort()).toEqual(
      [
        ['CUSTOMER', BigInt(PAID)],
        ['PLATFORM_ESCROW', BigInt(-PAID)],
      ].sort(),
    );
    expect(ledger.reduce((sum, e) => sum + e.amount, 0n)).toBe(0n);
    // Outbox: provider refund + lifecycle notification event.
    const events = await t.db.outboxEvent.findMany({
      where: { aggregateId: order.orderId },
      orderBy: { id: 'asc' },
    });
    expect(events.map((e) => e.eventType)).toEqual(['refund.requested', 'sub-order.refunded']);
    expect(events[1]?.payload).toEqual({
      orderId: order.orderId,
      subOrderId: s.id,
      customerId: order.customer.id,
      vendorId: s.vendor.id,
    });
  }

  describe('POST /v1/vendor/sub-orders/:id/reject', () => {
    it('owner rejects a PAID sub-order: whole refund through D12, order PARTIALLY_REFUNDED', async () => {
      const order = await paidOrder(['PAID', 'PAID']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');

      const res = await reject(s.owner, s.id);
      expect(res.statusCode).toBe(200);
      const body = VendorSubOrderSchema.parse(res.json());
      expect(body).toMatchObject({
        status: 'REFUNDED',
        refundReason: 'VENDOR_OUT_OF_STOCK',
        refundNote: 'hết hàng',
        slaDeadline: null,
      });

      await expectRefunded(order, 0, {
        reason: 'VENDOR_OUT_OF_STOCK',
        note: 'hết hàng',
        requestedById: s.owner.id,
      });
      expect((await t.db.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
        'PARTIALLY_REFUNDED',
      );
      // The other sub-order's paid_i stays in escrow.
      expect(await escrow(order.orderId)).toBe(BigInt(PAID));
    });

    it('staff rejects a PROCESSING sub-order (no note needed for a fixed reason)', async () => {
      const order = await paidOrder(['PROCESSING']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      const res = await reject(s.staff, s.id, { reason: 'VENDOR_CANNOT_SHIP' });
      expect(res.statusCode).toBe(200);
      await expectRefunded(order, 0, {
        reason: 'VENDOR_CANNOT_SHIP',
        note: null,
        requestedById: s.staff.id,
      });
      expect((await t.db.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
        'REFUNDED',
      );
      expect(await escrow(order.orderId)).toBe(0n);
    });

    it.each(['SHIPPED', 'DELIVERED', 'COMPLETED', 'REFUNDED'] as const)(
      'a %s sub-order → 409 invalid-status-transition, nothing written',
      async (status) => {
        const order = await paidOrder([status]);
        const s = order.subs[0];
        if (!s) throw new Error('no sub-order');
        const res = await reject(s.owner, s.id);
        expect(res.statusCode).toBe(409);
        expect(res.json<ErrorBody>()).toEqual({
          errorCode: 'order.error.invalid-status-transition',
          params: { from: status, to: 'REFUNDED' },
        });
        expect(await t.db.refund.count()).toBe(0);
        expect(await t.db.outboxEvent.count()).toBe(0);
      },
    );

    it("another shop's sub-order → 404 (IDOR), untouched", async () => {
      const order = await paidOrder(['PAID', 'PAID']);
      const [a, b] = order.subs;
      if (!a || !b) throw new Error('no sub-orders');
      const res = await reject(b.owner, a.id);
      expect(res.statusCode).toBe(404);
      expect(res.json<ErrorBody>().errorCode).toBe('sub-order.error.not-found');
      expect((await t.db.subOrder.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('PAID');
      expect(await t.db.refund.count()).toBe(0);
    });

    it('a customer (no vendor role) → 403', async () => {
      const order = await paidOrder(['PAID']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      expect((await reject(order.customer, s.id)).statusCode).toBe(403);
    });

    it('a suspended shop → 403 (membership guard; the refund re-checks the shop too)', async () => {
      const order = await paidOrder(['PAID']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      await t.db.vendor.update({ where: { id: s.vendor.id }, data: { status: 'SUSPENDED' } });
      const res = await reject(s.owner, s.id);
      expect(res.statusCode).toBe(403);
      expect(['common.error.forbidden', 'vendor.error.suspended']).toContain(
        res.json<ErrorBody>().errorCode,
      );
      expect(await t.db.refund.count()).toBe(0);
    });

    it('same key replays the first answer; a second reject with a new key → 409', async () => {
      const order = await paidOrder(['PAID']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      const key = ulid();
      const first = await reject(s.owner, s.id, undefined, key);
      const replay = await reject(s.owner, s.id, undefined, key);
      expect(first.statusCode).toBe(200);
      expect(replay.statusCode).toBe(200);
      expect(replay.headers[IDEMPOTENT_REPLAYED_HEADER]).toBe('true');
      expect(replay.json()).toEqual(first.json());
      expect((await reject(s.owner, s.id)).statusCode).toBe(409);
      expect(await t.db.refund.count()).toBe(1);
      expect(await stockOf(s.variant.id)).toBe(INITIAL_STOCK);
    });

    it('two concurrent rejects: one 200, one 409, one refund', async () => {
      const order = await paidOrder(['PAID']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      const results = await Promise.all([reject(s.owner, s.id), reject(s.staff, s.id)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(await t.db.refund.count()).toBe(1);
      expect(await stockOf(s.variant.id)).toBe(INITIAL_STOCK);
    });

    it('validates the body: unknown / customer reason, OTHER without note → 422', async () => {
      const order = await paidOrder(['PAID']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      for (const payload of [
        {},
        { reason: 'CUSTOMER_CHANGED_MIND' },
        { reason: 'VENDOR_OTHER' },
        { reason: 'NOPE' },
      ]) {
        expect((await reject(s.owner, s.id, payload)).statusCode).toBe(422);
      }
      expect(
        (await reject(s.owner, s.id, { reason: 'VENDOR_OTHER', note: 'shop closed' })).statusCode,
      ).toBe(200);
    });
  });

  describe('POST /v1/orders/:orderId/sub-orders/:id/cancel', () => {
    it('buyer cancels a PAID sub-order: refund + stock + ledger, returns the order', async () => {
      const order = await paidOrder(['PAID', 'PROCESSING']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      const res = await cancel(order.customer, order.orderId, s.id, {
        reason: 'CUSTOMER_OTHER',
        note: 'đặt nhầm địa chỉ',
      });
      expect(res.statusCode).toBe(200);
      const body = OrderSchema.parse(res.json());
      expect(body.status).toBe('PARTIALLY_REFUNDED');
      expect(body.subOrders.find((so) => so.id === s.id)).toMatchObject({
        status: 'REFUNDED',
        refundReason: 'CUSTOMER_OTHER',
        refundNote: 'đặt nhầm địa chỉ',
      });
      await expectRefunded(order, 0, {
        reason: 'CUSTOMER_OTHER',
        note: 'đặt nhầm địa chỉ',
        requestedById: order.customer.id,
      });
    });

    it.each(['PROCESSING', 'SHIPPED', 'DELIVERED', 'COMPLETED', 'REFUNDED'] as const)(
      'a %s sub-order (accepted or later) → 409, nothing written',
      async (status) => {
        const order = await paidOrder([status]);
        const s = order.subs[0];
        if (!s) throw new Error('no sub-order');
        const res = await cancel(order.customer, order.orderId, s.id);
        expect(res.statusCode).toBe(409);
        expect(res.json<ErrorBody>()).toEqual({
          errorCode: 'order.error.invalid-status-transition',
          params: { from: status, to: 'REFUNDED' },
        });
        expect(await t.db.refund.count()).toBe(0);
        expect(await stockOf(s.variant.id)).toBe(INITIAL_STOCK - QTY);
      },
    );

    it("another buyer's order → 404 order.error.not-found; sub-order of another order → 404", async () => {
      const order = await paidOrder(['PAID']);
      const other = await paidOrder(['PAID']);
      const s = order.subs[0];
      const o = other.subs[0];
      if (!s || !o) throw new Error('no sub-order');
      const stranger = await cancel(other.customer, order.orderId, s.id);
      expect(stranger.statusCode).toBe(404);
      expect(stranger.json<ErrorBody>().errorCode).toBe('order.error.not-found');
      const mixed = await cancel(order.customer, order.orderId, o.id);
      expect(mixed.statusCode).toBe(404);
      expect(mixed.json<ErrorBody>().errorCode).toBe('sub-order.error.not-found');
      expect(await t.db.refund.count()).toBe(0);
    });

    it('same key replays; a vendor-only reason → 422; missing key → 400', async () => {
      const order = await paidOrder(['PAID']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      expect(
        (await cancel(order.customer, order.orderId, s.id, { reason: 'VENDOR_OUT_OF_STOCK' }))
          .statusCode,
      ).toBe(422);
      const noKey = await t.app.inject({
        method: 'POST',
        url: `/v1/orders/${order.orderId}/sub-orders/${s.id}/cancel`,
        headers: await t.authHeader(order.customer),
        payload: { reason: 'CUSTOMER_CHANGED_MIND' },
      });
      expect(noKey.statusCode).toBe(400);
      const key = ulid();
      const first = await cancel(order.customer, order.orderId, s.id, undefined, key);
      const replay = await cancel(order.customer, order.orderId, s.id, undefined, key);
      expect(first.statusCode).toBe(200);
      expect(replay.headers[IDEMPOTENT_REPLAYED_HEADER]).toBe('true');
      expect(await t.db.refund.count()).toBe(1);
    });

    it('a free sub-order (paid_i = 0): Refund SUCCEEDED at once, no ledger, no provider call', async () => {
      const order = await paidOrder(['PAID']);
      const s = order.subs[0];
      if (!s) throw new Error('no sub-order');
      await t.db.subOrder.update({
        where: { id: s.id },
        data: { platformDiscountAmount: BigInt(PAID) },
      });
      const res = await cancel(order.customer, order.orderId, s.id);
      expect(res.statusCode).toBe(200);
      expect((await t.db.refund.findFirstOrThrow({ where: { subOrderId: s.id } })).status).toBe(
        'SUCCEEDED',
      );
      expect(await t.db.ledgerEntry.count({ where: { entryType: 'REFUND' } })).toBe(0);
      const events = await t.db.outboxEvent.findMany({ where: { aggregateId: order.orderId } });
      expect(events.map((e) => e.eventType)).toEqual(['sub-order.refunded']);
    });
  });
});
