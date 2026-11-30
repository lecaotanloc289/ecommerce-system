import {
  CheckoutSchema,
  MAX_OPEN_UNPAID_ORDERS,
  MAX_UNPAID_ORDERS_PER_DAY,
  ProductDetailSchema,
  UNPAID_ORDERS_WINDOW_MS,
  VendorProductSchema,
} from '@repo/core';
import { ulid } from 'ulid';
import { IDEMPOTENT_REPLAYED_HEADER } from '../../src/common/idempotency/idempotency.interceptor';
import { CheckoutService } from '../../src/orders/checkout.service';
import { cancelOrder } from '../../src/orders/order-cancellation';
import {
  type TestApp,
  createTestApp,
  makeAddress,
  makeCategory,
  makePlatformSettings,
  makeProduct,
  makeShippingMethod,
  makeUser,
  makeVendor,
} from '../support';

interface ErrorBody {
  errorCode: string;
  params: Record<string, unknown>;
}

interface CartLineBody {
  variantId: string;
  quantity: number;
  maxPerCustomer: number | null;
}

interface CartBody {
  groups: { lines: CartLineBody[] }[];
}

interface MergeBody {
  cart: CartBody;
  adjustments: {
    variantId: string;
    reason: string;
    requestedQuantity: number;
    appliedQuantity: number;
  }[];
}

/**
 * Decision H12 (plan 2026-11-26): one account must not be able to hold a variant's whole stock by
 * checking out, cancelling (or letting the order expire) and checking out again. Layer 1 = rolling
 * cap on unpaid orders per customer; layer 2 = the vendor's per-product `maxPerCustomer`.
 */
describe('stock hoarding guards (Testcontainers)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());

  beforeEach(async () => {
    await t.reset();
    await makePlatformSettings(t.db);
  });

  async function customer() {
    const user = await makeUser(t.db);
    const address = await makeAddress(t.db, { userId: user.id, isDefault: true });
    return { user, address, headers: await t.authHeader(user) };
  }

  /** One ACTIVE vendor, one product (`variants` stock each) and a shipping method. */
  async function shop(options: { stock?: number[]; maxPerCustomer?: number | null } = {}) {
    const { vendor } = await makeVendor(t.db);
    const product = await makeProduct(t.db, {
      vendorId: vendor.id,
      price: 100_000,
      variants: (options.stock ?? [10]).map((stockOnHand) => ({ stockOnHand })),
      maxPerCustomer: options.maxPerCustomer ?? null,
    });
    const method = await makeShippingMethod(t.db, { vendorId: vendor.id });
    const [a, b] = product.variants;
    if (!a) throw new Error('no variant');
    return { vendor, product, a, b, method };
  }

  type Shop = Awaited<ReturnType<typeof shop>>;
  type Buyer = Awaited<ReturnType<typeof customer>>;

  const body = (buyer: Buyer, s: Shop, items: { variantId: string; quantity: number }[]) => ({
    items,
    addressId: buyer.address.id,
    shippingMethodIds: [s.method.id],
    provider: 'VNPAY',
  });

  const checkout = (buyer: Buyer, payload: object, key: string = ulid()) =>
    t.app.inject({
      method: 'POST',
      url: '/v1/orders/checkout',
      headers: { ...buyer.headers, 'idempotency-key': key },
      payload,
    });

  const post = (headers: Record<string, string>, url: string, payload?: object) =>
    t.app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'idempotency-key': ulid() },
      ...(payload && { payload }),
    });

  const put = (headers: Record<string, string>, url: string, payload: object) =>
    t.app.inject({
      method: 'PUT',
      url,
      headers: { ...headers, 'idempotency-key': ulid() },
      payload,
    });

  const reserved = async (variantId: string) =>
    (await t.db.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stockReserved;

  /** Checkout that must succeed; returns the order id. */
  async function placed(buyer: Buyer, payload: object): Promise<string> {
    const res = await checkout(buyer, payload);
    expect(res.statusCode).toBe(201);
    return res.json<{ id: string }>().id;
  }

  /** Moves an order (and its sub-orders) to `status` directly, as payment / refunds would. */
  async function setStatus(orderId: string, status: 'PAID' | 'REFUNDED') {
    await t.db.order.update({ where: { id: orderId }, data: { status } });
    await t.db.subOrder.updateMany({ where: { orderId }, data: { status } });
  }

  describe('layer 1: unpaid orders per rolling 24 h', () => {
    it('closes the cancel + re-checkout loop on a whole stock until the oldest order ages out', async () => {
      const hoarder = await customer();
      const s = await shop({ stock: [10] });
      const all = body(hoarder, s, [{ variantId: s.a.id, quantity: 10 }]);

      const ids: string[] = [];
      for (let i = 0; i < MAX_UNPAID_ORDERS_PER_DAY; i += 1) {
        const id = await placed(hoarder, all);
        ids.push(id);
        expect(await reserved(s.a.id)).toBe(10);
        if (i % 2 === 0) {
          expect((await post(hoarder.headers, `/v1/orders/${id}/cancel`)).statusCode).toBe(200);
        } else {
          // What the expiry job does once the payment deadline passed (`cancelOrder` contract).
          await t.db.$transaction((tx) => cancelOrder(tx, id, 'PAYMENT_EXPIRED'));
        }
        expect(await reserved(s.a.id)).toBe(0);
      }

      const oldest = await t.db.order.findUniqueOrThrow({ where: { id: ids[0] ?? '' } });
      const refused = await checkout(hoarder, all);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>()).toEqual({
        errorCode: 'checkout.error.too-many-recent-unpaid-orders',
        params: {
          limit: MAX_UNPAID_ORDERS_PER_DAY,
          retryAt: new Date(oldest.createdAt.getTime() + UNPAID_ORDERS_WINDOW_MS).toISOString(),
        },
      });
      expect(await reserved(s.a.id)).toBe(0);
      expect(await t.db.order.count()).toBe(MAX_UNPAID_ORDERS_PER_DAY);

      // Everyone else can buy now.
      const shopper = await customer();
      await placed(shopper, body(shopper, s, [{ variantId: s.a.id, quantity: 1 }]));

      // Time passes until `retryAt`: the oldest order leaves the 24 h window.
      await t.db.order.update({
        where: { id: oldest.id },
        data: { createdAt: new Date(Date.now() - UNPAID_ORDERS_WINDOW_MS) },
      });
      await placed(hoarder, body(hoarder, s, [{ variantId: s.a.id, quantity: 9 }]));
      expect(await reserved(s.a.id)).toBe(10);
    });

    it('the 24 h window: an order just inside it counts, one just outside does not', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [100] });
      const one = body(buyer, s, [{ variantId: s.a.id, quantity: 1 }]);
      const ids: string[] = [];
      for (let i = 0; i < MAX_UNPAID_ORDERS_PER_DAY; i += 1) {
        const id = await placed(buyer, one);
        ids.push(id);
        expect((await post(buyer.headers, `/v1/orders/${id}/cancel`)).statusCode).toBe(200);
      }
      const oldest = ids[0] ?? '';

      // One minute inside the window (well above test latency): still counted, and it is the order
      // whose exit `retryAt` announces.
      const inside = new Date(Date.now() - UNPAID_ORDERS_WINDOW_MS + 60_000);
      await t.db.order.update({ where: { id: oldest }, data: { createdAt: inside } });
      const refused = await checkout(buyer, one);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>().params).toEqual({
        limit: MAX_UNPAID_ORDERS_PER_DAY,
        retryAt: new Date(inside.getTime() + UNPAID_ORDERS_WINDOW_MS).toISOString(),
      });

      // One millisecond past the window: no longer counted.
      const outside = new Date(Date.now() - UNPAID_ORDERS_WINDOW_MS - 1);
      await t.db.order.update({ where: { id: oldest }, data: { createdAt: outside } });
      await placed(buyer, one);
    });

    it('counts unpaid orders only: not paid ones, nor cancelled ones the money reached', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [100] });
      const one = body(buyer, s, [{ variantId: s.a.id, quantity: 1 }]);

      const cancelled: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const id = await placed(buyer, one);
        expect((await post(buyer.headers, `/v1/orders/${id}/cancel`)).statusCode).toBe(200);
        cancelled.push(id);
      }
      // A late payment of a cancelled order (refund path) and a refunded one: paid for, not unpaid.
      await t.db.payment.updateMany({
        where: { orderId: cancelled[0] ?? '' },
        data: { status: 'CONFIRMED' },
      });
      await t.db.payment.updateMany({
        where: { orderId: cancelled[1] ?? '' },
        data: { status: 'REFUNDED' },
      });
      // 2 counted → three more fit (open cap: 3 at once).
      const open: string[] = [];
      for (let i = 0; i < MAX_OPEN_UNPAID_ORDERS; i += 1) open.push(await placed(buyer, one));

      const refused = await checkout(buyer, one);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>().errorCode).toBe(
        'checkout.error.too-many-recent-unpaid-orders',
      );

      // Paying an open order frees a slot of both caps.
      await setStatus(open[0] ?? '', 'PAID');
      await placed(buyer, one);
    });

    it('does not count payment retries (they create no order)', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [100] });
      const one = body(buyer, s, [{ variantId: s.a.id, quantity: 1 }]);
      const first = await placed(buyer, one);
      for (let i = 0; i < MAX_UNPAID_ORDERS_PER_DAY + 1; i += 1) {
        await t.db.payment.updateMany({
          where: { orderId: first, status: 'PENDING' },
          data: { status: 'FAILED' },
        });
        expect((await post(buyer.headers, `/v1/orders/${first}/payments`, {})).statusCode).toBe(
          201,
        );
      }
      expect(await t.db.payment.count({ where: { orderId: first } })).toBe(
        MAX_UNPAID_ORDERS_PER_DAY + 2,
      );
      // Only `first` counted: four more orders fit (two cancelled to stay under the open cap)...
      for (let i = 0; i < MAX_UNPAID_ORDERS_PER_DAY - 1; i += 1) {
        const id = await placed(buyer, one);
        if (i < 2) await post(buyer.headers, `/v1/orders/${id}/cancel`);
      }
      // ...and the next one is the 6th order of the window.
      const refused = await checkout(buyer, one);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>().errorCode).toBe(
        'checkout.error.too-many-recent-unpaid-orders',
      );
    });

    it('answers an idempotent replay of an order at the cap instead of refusing it', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [100] });
      const one = body(buyer, s, [{ variantId: s.a.id, quantity: 1 }]);
      for (let i = 0; i < MAX_UNPAID_ORDERS_PER_DAY - 1; i += 1) {
        const id = await placed(buyer, one);
        await post(buyer.headers, `/v1/orders/${id}/cancel`);
      }
      const key = ulid();
      const created = await checkout(buyer, one, key);
      expect(created.statusCode).toBe(201);
      const orderId = created.json<{ id: string }>().id;

      // The cap is reached: a new key is refused, the same key replays (Redis record)...
      expect((await checkout(buyer, one)).statusCode).toBe(409);
      const replay = await checkout(buyer, one, key);
      expect(replay.statusCode).toBe(201);
      expect(replay.headers[IDEMPOTENT_REPLAYED_HEADER]).toBe('true');
      expect(replay.json<{ id: string }>().id).toBe(orderId);
      // ...and so does the DB backstop when the Redis record is gone.
      const service = t.app.get(CheckoutService);
      await expect(
        service.checkout(buyer.user.id, CheckoutSchema.parse(one), key, '127.0.0.1'),
      ).resolves.toBe(orderId);
      expect(await t.db.order.count({ where: { customerId: buyer.user.id } })).toBe(
        MAX_UNPAID_ORDERS_PER_DAY,
      );
    });

    it('lets only one of several concurrent checkouts take the last slot', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [100] });
      const one = body(buyer, s, [{ variantId: s.a.id, quantity: 1 }]);
      for (let i = 0; i < MAX_UNPAID_ORDERS_PER_DAY - 1; i += 1) {
        const id = await placed(buyer, one);
        await post(buyer.headers, `/v1/orders/${id}/cancel`);
      }
      const results = await Promise.all([0, 1, 2].map(() => checkout(buyer, one)));
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
      for (const r of results.filter((x) => x.statusCode === 409)) {
        expect(r.json<ErrorBody>().errorCode).toBe('checkout.error.too-many-recent-unpaid-orders');
      }
      expect(await t.db.order.count()).toBe(MAX_UNPAID_ORDERS_PER_DAY);
      expect(await reserved(s.a.id)).toBe(1);
    });
  });

  describe('layer 2: per-product max per customer', () => {
    it('counts every variant and the buyer’s unpaid + paid orders, not cancelled / refunded ones', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [50, 50], maxPerCustomer: 5 });
      const b = s.b;
      if (!b) throw new Error('second variant missing');

      const paid = await placed(buyer, body(buyer, s, [{ variantId: s.a.id, quantity: 2 }]));
      await setStatus(paid, 'PAID');
      const unpaid = await placed(buyer, body(buyer, s, [{ variantId: b.id, quantity: 2 }]));

      // 4 already ordered (2 paid + 2 unpaid) + 1 + 1 > 5.
      const refused = await checkout(
        buyer,
        body(buyer, s, [
          { variantId: s.a.id, quantity: 1 },
          { variantId: b.id, quantity: 1 },
        ]),
      );
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>()).toEqual({
        errorCode: 'checkout.error.purchase-limit-exceeded',
        params: { productId: s.product.id, limit: 5, alreadyOrdered: 4 },
      });
      expect(await reserved(s.a.id)).toBe(2);
      expect(await reserved(b.id)).toBe(2);

      // Exactly at the limit is fine; one more is not.
      const fifth = await placed(buyer, body(buyer, s, [{ variantId: s.a.id, quantity: 1 }]));
      const over = await checkout(buyer, body(buyer, s, [{ variantId: b.id, quantity: 1 }]));
      expect(over.statusCode).toBe(409);
      expect(over.json<ErrorBody>().params).toMatchObject({ alreadyOrdered: 5 });

      // A cancelled order stops counting...
      expect((await post(buyer.headers, `/v1/orders/${unpaid}/cancel`)).statusCode).toBe(200);
      await placed(buyer, body(buyer, s, [{ variantId: b.id, quantity: 2 }]));
      // ...and so does a refunded one.
      await setStatus(paid, 'REFUNDED');
      await placed(buyer, body(buyer, s, [{ variantId: s.a.id, quantity: 2 }]));
      // Paid orders still count (paying `fifth` also keeps the buyer under the open-order cap).
      await setStatus(fifth, 'PAID');
      const again = await checkout(buyer, body(buyer, s, [{ variantId: b.id, quantity: 1 }]));
      expect(again.statusCode).toBe(409);
      expect(again.json<ErrorBody>()).toEqual({
        errorCode: 'checkout.error.purchase-limit-exceeded',
        params: { productId: s.product.id, limit: 5, alreadyOrdered: 5 },
      });

      // The limit is per customer: another buyer gets their own 5.
      const other = await customer();
      await placed(other, body(other, s, [{ variantId: b.id, quantity: 5 }]));
    });

    it('refuses a first order that alone is over the limit (alreadyOrdered 0), reserving nothing', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [20], maxPerCustomer: 3 });
      const refused = await checkout(buyer, body(buyer, s, [{ variantId: s.a.id, quantity: 4 }]));
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>()).toEqual({
        errorCode: 'checkout.error.purchase-limit-exceeded',
        params: { productId: s.product.id, limit: 3, alreadyOrdered: 0 },
      });
      expect(await t.db.order.count()).toBe(0);
      expect(await reserved(s.a.id)).toBe(0);
      await placed(buyer, body(buyer, s, [{ variantId: s.a.id, quantity: 3 }]));
    });

    it('two vendors, two limited products: names the one over its limit and rolls back everything', async () => {
      const buyer = await customer();
      const ok = await shop({ stock: [20], maxPerCustomer: 5 });
      const over = await shop({ stock: [20], maxPerCustomer: 2 });
      const payload = {
        items: [
          { variantId: ok.a.id, quantity: 5 },
          { variantId: over.a.id, quantity: 3 },
        ],
        addressId: buyer.address.id,
        shippingMethodIds: [ok.method.id, over.method.id],
        provider: 'VNPAY',
      };
      const refused = await checkout(buyer, payload);
      expect(refused.statusCode).toBe(409);
      expect(refused.json<ErrorBody>()).toEqual({
        errorCode: 'checkout.error.purchase-limit-exceeded',
        params: { productId: over.product.id, limit: 2, alreadyOrdered: 0 },
      });
      expect(await t.db.order.count()).toBe(0);
      expect(await t.db.subOrder.count()).toBe(0);
      expect(await t.db.payment.count()).toBe(0);
      expect(await t.db.outboxEvent.count()).toBe(0);
      expect(await reserved(ok.a.id)).toBe(0);
      expect(await reserved(over.a.id)).toBe(0);

      const fixed = {
        ...payload,
        items: [payload.items[0], { variantId: over.a.id, quantity: 2 }],
      };
      await placed(buyer, fixed);
      expect(await reserved(ok.a.id)).toBe(5);
      expect(await reserved(over.a.id)).toBe(2);
    });

    it.each([
      ['PAID', 1],
      ['PROCESSING', 1],
      ['SHIPPED', 1],
      ['DELIVERED', 1],
      ['COMPLETED', 1],
      ['REFUNDED', 0],
      ['CANCELLED', 0],
    ] as const)('a %s sub-order counts %i unit toward the limit', async (status, counted) => {
      const buyer = await customer();
      const s = await shop({ stock: [20], maxPerCustomer: 2 });
      const earlier = await placed(buyer, body(buyer, s, [{ variantId: s.a.id, quantity: 1 }]));
      // Moved directly: the limit only reads sub-order statuses.
      await t.db.subOrder.updateMany({ where: { orderId: earlier }, data: { status } });

      const two = await checkout(buyer, body(buyer, s, [{ variantId: s.a.id, quantity: 2 }]));
      if (counted === 0) {
        expect(two.statusCode).toBe(201);
      } else {
        expect(two.statusCode).toBe(409);
        expect(two.json<ErrorBody>().params).toEqual({
          productId: s.product.id,
          limit: 2,
          alreadyOrdered: 1,
        });
      }
    });

    it('a product without a limit only answers to stock', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [200] });
      const many = body(buyer, s, [{ variantId: s.a.id, quantity: 99 }]);
      await placed(buyer, many);
      await placed(buyer, many);
      expect(await reserved(s.a.id)).toBe(198);
    });

    it('two concurrent checkouts of one buyer cannot both pass the limit', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [100], maxPerCustomer: 3 });
      const two = body(buyer, s, [{ variantId: s.a.id, quantity: 2 }]);
      const results = await Promise.all([checkout(buyer, two), checkout(buyer, two)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      const loser = results.find((r) => r.statusCode === 409);
      expect(loser?.json<ErrorBody>()).toEqual({
        errorCode: 'checkout.error.purchase-limit-exceeded',
        params: { productId: s.product.id, limit: 3, alreadyOrdered: 2 },
      });
      expect(await t.db.order.count()).toBe(1);
      expect(await reserved(s.a.id)).toBe(2);
    });

    it('replays an order placed at the limit instead of refusing it', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [10], maxPerCustomer: 2 });
      const two = body(buyer, s, [{ variantId: s.a.id, quantity: 2 }]);
      const key = ulid();
      const first = await checkout(buyer, two, key);
      expect(first.statusCode).toBe(201);
      const replay = await checkout(buyer, two, key);
      expect(replay.statusCode).toBe(201);
      expect(replay.json<{ id: string }>().id).toBe(first.json<{ id: string }>().id);
      expect((await checkout(buyer, two)).statusCode).toBe(409);
    });
  });

  describe('cart (advisory)', () => {
    const lines = (res: { json<T>(): T }) => res.json<CartBody>().groups.flatMap((g) => g.lines);

    it('PUT refuses a quantity over the limit, counting the product’s other lines', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [10, 10], maxPerCustomer: 3 });
      const b = s.b;
      if (!b) throw new Error('second variant missing');
      const item = (variantId: string) => `/v1/cart/items/${variantId}`;

      expect((await put(buyer.headers, item(s.a.id), { quantity: 3 })).statusCode).toBe(200);
      const over = await put(buyer.headers, item(s.a.id), { quantity: 4 });
      expect(over.statusCode).toBe(409);
      expect(over.json<ErrorBody>()).toEqual({
        errorCode: 'cart.error.purchase-limit-exceeded',
        params: { variantId: s.a.id, productId: s.product.id, limit: 3 },
      });
      // Another variant of the same product counts too.
      expect((await put(buyer.headers, item(b.id), { quantity: 1 })).statusCode).toBe(409);
      expect((await put(buyer.headers, item(s.a.id), { quantity: 2 })).statusCode).toBe(200);
      const ok = await put(buyer.headers, item(b.id), { quantity: 1 });
      expect(ok.statusCode).toBe(200);
      expect(lines(ok).map((l) => [l.quantity, l.maxPerCustomer])).toEqual([
        [2, 3],
        [1, 3],
      ]);

      // The vendor lowers the limit: lines above it may still be lowered, never raised.
      await t.db.product.update({ where: { id: s.product.id }, data: { maxPerCustomer: 1 } });
      expect((await put(buyer.headers, item(s.a.id), { quantity: 1 })).statusCode).toBe(200);
      expect((await put(buyer.headers, item(b.id), { quantity: 2 })).statusCode).toBe(409);

      // No limit: stock only.
      const free = await shop({ stock: [10] });
      expect((await put(buyer.headers, item(free.a.id), { quantity: 10 })).statusCode).toBe(200);
    });

    it('merge clamps to the limit across variants and reports CLAMPED', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [10, 10], maxPerCustomer: 3 });
      const b = s.b;
      if (!b) throw new Error('second variant missing');
      expect(
        (await put(buyer.headers, `/v1/cart/items/${s.a.id}`, { quantity: 2 })).statusCode,
      ).toBe(200);

      const res = await post(buyer.headers, '/v1/cart/merge', {
        items: [
          { variantId: s.a.id, quantity: 2 },
          { variantId: b.id, quantity: 2 },
        ],
      });
      expect(res.statusCode).toBe(200);
      const merged = res.json<MergeBody>();
      expect(merged.adjustments).toEqual([
        { variantId: s.a.id, reason: 'CLAMPED', requestedQuantity: 4, appliedQuantity: 3 },
        { variantId: b.id, reason: 'CLAMPED', requestedQuantity: 2, appliedQuantity: 0 },
      ]);
      expect(
        merged.cart.groups.flatMap((g) => g.lines).map((l) => [l.variantId, l.quantity]),
      ).toEqual([[s.a.id, 3]]);
    });
  });

  describe('cart merge above a lowered limit', () => {
    it('never lowers the existing lines and adds nothing more of that product', async () => {
      const buyer = await customer();
      const s = await shop({ stock: [10, 10], maxPerCustomer: 3 });
      const b = s.b;
      if (!b) throw new Error('second variant missing');
      expect(
        (await put(buyer.headers, `/v1/cart/items/${s.a.id}`, { quantity: 3 })).statusCode,
      ).toBe(200);
      await t.db.product.update({ where: { id: s.product.id }, data: { maxPerCustomer: 1 } });

      const res = await post(buyer.headers, '/v1/cart/merge', {
        items: [
          { variantId: s.a.id, quantity: 1 },
          { variantId: b.id, quantity: 1 },
        ],
      });
      expect(res.statusCode).toBe(200);
      const merged = res.json<MergeBody>();
      expect(merged.adjustments).toEqual([
        { variantId: s.a.id, reason: 'CLAMPED', requestedQuantity: 4, appliedQuantity: 3 },
        { variantId: b.id, reason: 'CLAMPED', requestedQuantity: 1, appliedQuantity: 0 },
      ]);
      expect(
        merged.cart.groups
          .flatMap((g) => g.lines)
          .map((l) => [l.variantId, l.quantity, l.maxPerCustomer]),
      ).toEqual([[s.a.id, 3, 1]]);
    });
  });

  describe('vendor catalog + public detail', () => {
    it('sets, exposes and clears maxPerCustomer; out-of-range values are refused', async () => {
      const categoryId = (await makeCategory(t.db)).id;
      const { owner } = await makeVendor(t.db);
      const headers = await t.authHeader(owner);
      const slug = `p-${ulid().toLowerCase()}`;
      const upsert = (maxPerCustomer?: number | null) => ({
        translations: [
          { locale: 'VI', name: 'Áo khoác', slug },
          { locale: 'EN', name: 'Jacket', slug: `${slug}-en` },
        ],
        basePrice: { amount: 200_000, currency: 'VND' },
        variants: [
          {
            sku: `SKU-${ulid()}`,
            attributes: {},
            price: { amount: 200_000, currency: 'VND' },
            stockOnHand: 5,
          },
        ],
        categoryIds: [categoryId],
        ...(maxPerCustomer !== undefined && { maxPerCustomer }),
      });

      const created = await post(headers, '/v1/vendor/products', upsert(2));
      expect(created.statusCode).toBe(201);
      const product = VendorProductSchema.parse(created.json<unknown>());
      expect(product.maxPerCustomer).toBe(2);
      expect((await post(headers, `/v1/vendor/products/${product.id}/publish`)).statusCode).toBe(
        200,
      );

      const detail = await t.app.inject({ method: 'GET', url: `/v1/products/${slug}` });
      expect(ProductDetailSchema.parse(detail.json<unknown>()).maxPerCustomer).toBe(2);

      for (const bad of [0, 1000, 1.5]) {
        const res = await put(headers, `/v1/vendor/products/${product.id}`, upsert(bad));
        expect(res.statusCode).toBe(422);
      }
      const keptVariant = { ...upsert(null).variants[0], id: product.variants[0]?.id };
      const cleared = await put(headers, `/v1/vendor/products/${product.id}`, {
        ...upsert(),
        variants: [keptVariant],
      });
      expect(cleared.statusCode).toBe(200);
      expect(VendorProductSchema.parse(cleared.json<unknown>()).maxPerCustomer).toBeNull();
      const after = await t.app.inject({ method: 'GET', url: `/v1/products/${slug}` });
      expect(ProductDetailSchema.parse(after.json<unknown>()).maxPerCustomer).toBeNull();
    });
  });
});
