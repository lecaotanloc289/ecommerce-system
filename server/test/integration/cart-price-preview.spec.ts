import { ulid } from 'ulid';
import {
  type TestApp,
  createTestApp,
  makeAddress,
  makeCategory,
  makeCoupon,
  makePlatformSettings,
  makeProduct,
  makeShippingMethod,
  makeUser,
  makeVendor,
} from '../support';

interface Money {
  amount: number;
  currency: string;
}
interface Preview {
  currency: string;
  subOrders: {
    vendorId: string;
    subtotal: Money;
    shipping: Money;
    vendorDiscount: Money;
    platformDiscount: Money;
    total: Money;
  }[];
  coupons: { code: string; scope: string; vendorId: string | null; discount: Money }[];
  itemsTotal: Money;
  shippingTotal: Money;
  discountTotal: Money;
  grandTotal: Money;
}
interface ErrorBody {
  errorCode: string;
  params?: Record<string, unknown>;
}

const vnd = (amount: number): Money => ({ amount, currency: 'VND' });

describe('POST /v1/cart/price-preview (Testcontainers, T11.3)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(async () => {
    await t.reset();
    await makePlatformSettings(t.db, { commissionBps: 1000, maxCouponStack: 3 });
  });

  /** Two vendors, odd prices (rounding + allocation), a vendor and a platform coupon. */
  async function setup() {
    const customer = await makeUser(t.db);
    const address = await makeAddress(t.db, { userId: customer.id });
    const a = await makeVendor(t.db);
    const b = await makeVendor(t.db);
    const category = await makeCategory(t.db, { commissionBpsOverride: 1250 });
    const pa = await makeProduct(t.db, {
      vendorId: a.vendor.id,
      price: 123_457,
      categoryIds: [category.id],
      variants: [{ stockOnHand: 5 }],
    });
    const pb = await makeProduct(t.db, { vendorId: b.vendor.id, price: 77_777 });
    const ma = await makeShippingMethod(t.db, { vendorId: a.vendor.id, price: 30_000 });
    const mb = await makeShippingMethod(t.db, { vendorId: b.vendor.id, price: 25_000 });
    await makeCoupon(t.db, {
      scope: 'VENDOR',
      vendorId: a.vendor.id,
      code: 'SHOPA7',
      discountValue: 700,
    });
    const platform = await makeCoupon(t.db, {
      code: 'PLAT15K',
      discountType: 'FIXED',
      discountValue: 15_001,
      perUserLimit: 1,
    });
    const va = pa.variants[0];
    const vb = pb.variants[0];
    if (!va || !vb) throw new Error('variants missing');
    const pricing = {
      items: [
        { variantId: va.id, quantity: 3 },
        { variantId: vb.id, quantity: 2 },
      ],
      shippingMethodIds: [ma.id, mb.id],
      couponCodes: ['shopa7', 'PLAT15K'],
    };
    return { customer, address, a, b, va, vb, platform, pricing };
  }

  async function preview(user: Awaited<ReturnType<typeof makeUser>>, body: object) {
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/cart/price-preview',
      headers: await t.authHeader(user),
      payload: body,
    });
    return { status: res.statusCode, body: res.json<unknown>() };
  }

  it('prices exactly like the checkout that follows, without holding stock or using coupons', async () => {
    const { customer, address, a, b, va, pricing } = await setup();
    const res = await preview(customer, pricing);
    expect(res.status).toBe(200);
    const p = res.body as Preview;

    // Nothing was written by the preview.
    expect(
      (await t.db.productVariant.findUniqueOrThrow({ where: { id: va.id } })).stockReserved,
    ).toBe(0);
    expect(await t.db.couponRedemption.count()).toBe(0);
    expect(await t.db.order.count()).toBe(0);

    // A second preview gives the same numbers (no coupon use was consumed).
    expect((await preview(customer, pricing)).body).toEqual(p);

    const checkout = await t.app.inject({
      method: 'POST',
      url: '/v1/orders/checkout',
      headers: { ...(await t.authHeader(customer)), 'idempotency-key': ulid() },
      payload: { ...pricing, addressId: address.id, provider: 'VNPAY' },
    });
    expect(checkout.statusCode).toBe(201);
    const order = await t.db.order.findFirstOrThrow({ include: { subOrders: true } });
    expect(p.currency).toBe(order.currency);
    expect(p.itemsTotal).toEqual(vnd(Number(order.itemsTotalAmount)));
    expect(p.shippingTotal).toEqual(vnd(Number(order.shippingTotalAmount)));
    expect(p.discountTotal).toEqual(vnd(Number(order.discountTotalAmount)));
    expect(p.grandTotal).toEqual(vnd(Number(order.grandTotalAmount)));
    for (const subOrder of order.subOrders) {
      const previewed = p.subOrders.find((s) => s.vendorId === subOrder.vendorId);
      expect(previewed).toEqual({
        vendorId: subOrder.vendorId,
        subtotal: vnd(Number(subOrder.subtotalAmount)),
        shipping: vnd(Number(subOrder.shippingAmount)),
        vendorDiscount: vnd(Number(subOrder.discountAmount)),
        platformDiscount: vnd(Number(subOrder.platformDiscountAmount)),
        total: vnd(
          Number(
            subOrder.subtotalAmount +
              subOrder.shippingAmount -
              subOrder.discountAmount -
              subOrder.platformDiscountAmount,
          ),
        ),
      });
    }
    // Vendor order follows the cart (first appearance), coupons carry their codes.
    expect(p.subOrders.map((s) => s.vendorId)).toEqual([a.vendor.id, b.vendor.id]);
    expect(p.coupons.map((c) => [c.code, c.scope, c.vendorId])).toEqual([
      ['SHOPA7', 'VENDOR', a.vendor.id],
      ['PLAT15K', 'PLATFORM', null],
    ]);
    const redemptions = await t.db.couponRedemption.findMany({ orderBy: { id: 'asc' } });
    expect(redemptions.map((r) => Number(r.discountAmount)).sort()).toEqual(
      p.coupons.map((c) => c.discount.amount).sort(),
    );
    // Hand-checked: 3 × 123 457 = 370 371, 7% floor = 25 925; 2 × 77 777 = 155 554.
    expect(p.subOrders[0]?.vendorDiscount).toEqual(vnd(25_925));
    expect(p.grandTotal).toEqual(vnd(370_371 + 155_554 + 55_000 - 25_925 - 15_001));
  });

  it('answers the coupon errors checkout would (after a use, the per-user limit applies)', async () => {
    const { customer, address, pricing } = await setup();
    const unknown = await preview(customer, { ...pricing, couponCodes: ['NOPE'] });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ errorCode: 'coupon.error.not-found', params: { code: 'NOPE' } });

    const checkout = await t.app.inject({
      method: 'POST',
      url: '/v1/orders/checkout',
      headers: { ...(await t.authHeader(customer)), 'idempotency-key': ulid() },
      payload: { ...pricing, addressId: address.id, provider: 'VNPAY' },
    });
    expect(checkout.statusCode).toBe(201);
    const used = await preview(customer, { ...pricing, couponCodes: ['PLAT15K'] });
    expect(used.status).toBe(422);
    expect((used.body as ErrorBody).errorCode).toBe('coupon.error.usage-limit-reached');
  });

  it('resolves a code shared by a shop and the platform to the platform coupon only while it is on', async () => {
    const { customer, a, pricing } = await setup();
    // A shop may hold a code the platform also uses (codes are per namespace, T11.3 review).
    await makeCoupon(t.db, {
      scope: 'VENDOR',
      vendorId: a.vendor.id,
      code: 'SHARED',
      discountValue: 500,
    });
    const platform = await makeCoupon(t.db, {
      code: 'SHARED',
      discountValue: 300,
      isActive: false,
    });
    const body = { ...pricing, couponCodes: ['shared'] };

    const off = await preview(customer, body);
    expect(off.status).toBe(200);
    expect((off.body as Preview).coupons.map((c) => [c.code, c.scope])).toEqual([
      ['SHARED', 'VENDOR'],
    ]);

    await t.db.coupon.update({ where: { id: platform.id }, data: { isActive: true } });
    const on = await preview(customer, body);
    expect(on.status).toBe(200);
    expect((on.body as Preview).coupons.map((c) => [c.code, c.scope])).toEqual([
      ['SHARED', 'PLATFORM'],
    ]);
  });

  it('reports out-of-stock and unsellable lines like checkout, still writing nothing', async () => {
    const { customer, a, va, pricing } = await setup();
    const over = await preview(customer, {
      ...pricing,
      items: [{ variantId: va.id, quantity: 6 }, pricing.items[1]],
    });
    expect(over.status).toBe(409);
    expect(over.body).toEqual({
      errorCode: 'checkout.error.out-of-stock',
      params: { variantId: va.id },
    });

    const missing = await preview(customer, {
      ...pricing,
      shippingMethodIds: [pricing.shippingMethodIds[0]],
    });
    expect(missing.status).toBe(422);
    expect((missing.body as ErrorBody).errorCode).toBe('checkout.error.shipping-method-missing');

    await t.db.vendor.update({ where: { id: a.vendor.id }, data: { status: 'SUSPENDED' } });
    const suspended = await preview(customer, pricing);
    expect(suspended.status).toBe(409);
    expect((suspended.body as ErrorBody).errorCode).toBe('product.error.not-available');
    expect(await t.db.productVariant.aggregate({ _sum: { stockReserved: true } })).toEqual({
      _sum: { stockReserved: 0 },
    });
  });

  it('requires a signed-in customer', async () => {
    const { pricing } = await setup();
    const anonymous = await t.app.inject({
      method: 'POST',
      url: '/v1/cart/price-preview',
      payload: pricing,
    });
    expect(anonymous.statusCode).toBe(401);
    const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
    expect((await preview(staff, pricing)).status).toBe(403);
  });
});
