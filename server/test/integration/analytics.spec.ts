import {
  type Currency,
  PlatformAnalyticsSummarySchema,
  PlatformAnalyticsTimeseriesSchema,
  PlatformQueueCountsSchema,
  PlatformTopCategoriesSchema,
  PlatformTopVendorsSchema,
  type SubOrderStatus,
  VendorAnalyticsSummarySchema,
  VendorAnalyticsTimeseriesSchema,
  VendorSubOrderCountsSchema,
  VendorTopProductsSchema,
  type WithdrawalStatus,
} from '@repo/core';
import { monotonicFactory } from 'ulid';
import {
  type TestApp,
  createTestApp,
  makeCategory,
  makePlatformSettings,
  makeProduct,
  makeUser,
  makeVendor,
} from '../support';
import type { Db } from '../support/test-app';

const ulid = monotonicFactory();

/** A Vietnam wall-clock time (UTC+7) as a UTC instant: `vn('2026-11-10T00:00')`. */
const vn = (local: string): Date => new Date(`${local}:00+07:00`);

interface SaleSpec {
  customerId: string;
  vendorId: string;
  variantId: string;
  at: Date;
  status?: SubOrderStatus;
  currency?: Currency;
  subtotal?: number;
  shipping?: number;
  discount?: number;
  platformDiscount?: number;
  commission?: number;
  quantity?: number;
}

interface Sale {
  orderId: string;
  subOrderId: string;
  paymentId: string;
}

/** Order + one sub-order + item + CONFIRMED payment straight into the DB (as if paid) at `at`. */
async function makeSale(db: Db, spec: SaleSpec): Promise<Sale> {
  const currency = spec.currency ?? 'VND';
  const subtotal = BigInt(spec.subtotal ?? 200_000);
  const shipping = BigInt(spec.shipping ?? 30_000);
  const discount = BigInt(spec.discount ?? 0);
  const platformDiscount = BigInt(spec.platformDiscount ?? 0);
  const quantity = spec.quantity ?? 1;
  const status = spec.status ?? 'PAID';
  const paid = subtotal + shipping - discount - platformDiscount;
  const orderStatus =
    status === 'AWAITING_PAYMENT' || status === 'CANCELLED' || status === 'REFUNDED'
      ? status
      : status === 'COMPLETED'
        ? 'COMPLETED'
        : 'PAID';
  const sale = { orderId: ulid(), subOrderId: ulid(), paymentId: ulid() };
  await db.order.create({
    data: {
      id: sale.orderId,
      customerId: spec.customerId,
      status: orderStatus,
      currency,
      itemsTotalAmount: subtotal,
      shippingTotalAmount: shipping,
      discountTotalAmount: discount + platformDiscount,
      grandTotalAmount: paid,
      idempotencyKey: ulid(),
      createdAt: spec.at,
    },
  });
  await db.subOrder.create({
    data: {
      id: sale.subOrderId,
      orderId: sale.orderId,
      vendorId: spec.vendorId,
      status,
      subtotalAmount: subtotal,
      shippingAmount: shipping,
      discountAmount: discount,
      platformDiscountAmount: platformDiscount,
      commissionAmount: BigInt(spec.commission ?? 0),
      currency,
      createdAt: spec.at,
      shippingAddress: { recipientName: 'A', phone: '0901234567', line1: '1', city: 'HCM' },
      items: {
        create: {
          id: ulid(),
          variantId: spec.variantId,
          productTitleSnapshot: 'Áo',
          variantAttributesSnapshot: {},
          unitPriceAmount: subtotal / BigInt(quantity),
          quantity,
          lineTotalAmount: subtotal,
          currency,
        },
      },
    },
  });
  await db.payment.create({
    data: {
      id: sale.paymentId,
      orderId: sale.orderId,
      provider: 'VNPAY',
      status: status === 'AWAITING_PAYMENT' || status === 'CANCELLED' ? 'PENDING' : 'CONFIRMED',
      amount: paid,
      currency,
      createdAt: spec.at,
    },
  });
  return sale;
}

async function makeRefund(
  db: Db,
  sale: Sale,
  opts: { at: Date; requestedById: string; status?: 'PENDING' | 'SUCCEEDED' | 'FAILED' },
) {
  const payment = await db.payment.findUniqueOrThrow({ where: { id: sale.paymentId } });
  return db.refund.create({
    data: {
      id: ulid(),
      subOrderId: sale.subOrderId,
      paymentId: sale.paymentId,
      amount: payment.amount,
      currency: payment.currency,
      status: opts.status ?? 'SUCCEEDED',
      reason: 'test',
      requestedById: opts.requestedById,
      createdAt: opts.at,
    },
  });
}

async function makeLedger(
  db: Db,
  spec: {
    account: 'PLATFORM_REVENUE' | 'VENDOR_WALLET' | 'PLATFORM_ESCROW';
    entryType: 'PAYOUT_OUT' | 'ESCROW_IN';
    amount: number;
    at: Date;
    currency?: Currency;
    vendorId?: string;
  },
) {
  await db.ledgerEntry.create({
    data: {
      id: ulid(),
      txnGroupId: ulid(),
      account: spec.account,
      entryType: spec.entryType,
      amount: BigInt(spec.amount),
      currency: spec.currency ?? 'VND',
      vendorId: spec.vendorId ?? null,
      createdAt: spec.at,
    },
  });
}

describe('analytics (Testcontainers)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  const get = (url: string, headers: Record<string, string>) =>
    t.app.inject({ method: 'GET', url, headers });

  /** Platform staff + two VND shops (one with a category'd product) + one USD shop. */
  async function world() {
    await makePlatformSettings(t.db);
    const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
    const category = await makeCategory(t.db, { name: 'Shirts' });
    const a = await makeVendor(t.db, { displayName: 'Shop A' });
    const b = await makeVendor(t.db, { displayName: 'Shop B' });
    const u = await makeVendor(t.db, { displayName: 'Shop USD', currency: 'USD' });
    const pa = await makeProduct(t.db, {
      vendorId: a.vendor.id,
      name: 'Shirt',
      categoryIds: [category.id],
    });
    const pb = await makeProduct(t.db, { vendorId: b.vendor.id, name: 'Hat' });
    const pu = await makeProduct(t.db, { vendorId: u.vendor.id, currency: 'USD', price: 1000 });
    const variant = (p: { variants: { id: string }[] }) => {
      const v = p.variants[0];
      if (!v) throw new Error('product without variant');
      return v.id;
    };
    const c1 = await makeUser(t.db);
    const c2 = await makeUser(t.db);
    return {
      staff,
      staffH: await t.authHeader(staff),
      category,
      a,
      b,
      u,
      va: variant(pa),
      vb: variant(pb),
      vu: variant(pu),
      productA: pa,
      c1,
      c2,
    };
  }

  describe('platform summary', () => {
    it('keeps VND and USD apart, subtracts refunds and reads revenue from the ledger', async () => {
      const w = await world();
      const nov = (d: string) => vn(`2026-11-${d}T10:00`);
      // VND: A sells 200k + 30k ship − 10k shop coupon (sales 220k), commission 20k, 5k platform coupon.
      await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at: nov('05'),
        discount: 10_000,
        platformDiscount: 5_000,
        commission: 20_000,
        quantity: 2,
      });
      // VND: B sells 100k + 30k, COMPLETED.
      await makeSale(t.db, {
        customerId: w.c2.id,
        vendorId: w.b.vendor.id,
        variantId: w.vb,
        at: nov('06'),
        subtotal: 100_000,
        status: 'COMPLETED',
        commission: 10_000,
      });
      // VND: A, refunded later in the range (sales 230k) — counted in GMV and in refunds.
      const refunded = await makeSale(t.db, {
        customerId: w.c2.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at: nov('07'),
        status: 'REFUNDED',
        commission: 20_000,
      });
      // First attempt FAILED, then the admin retry: one refund, on the first refund day.
      await makeRefund(t.db, refunded, {
        at: nov('08'),
        requestedById: w.staff.id,
        status: 'FAILED',
      });
      await makeRefund(t.db, refunded, { at: nov('09'), requestedById: w.staff.id });
      // VND: placed before the range, refunded inside it → refunds only.
      const old = await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.b.vendor.id,
        variantId: w.vb,
        at: vn('2026-10-20T10:00'),
        subtotal: 50_000,
        shipping: 0,
        status: 'REFUNDED',
      });
      await makeRefund(t.db, old, { at: nov('10'), requestedById: w.staff.id });
      // Never paid: ignored.
      for (const status of ['AWAITING_PAYMENT', 'CANCELLED'] as const) {
        await makeSale(t.db, {
          customerId: w.c1.id,
          vendorId: w.a.vendor.id,
          variantId: w.va,
          at: nov('05'),
          status,
          subtotal: 9_000_000,
        });
      }
      // USD: 10.00 + 0 shipping.
      await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.u.vendor.id,
        variantId: w.vu,
        at: nov('05'),
        currency: 'USD',
        subtotal: 1000,
        shipping: 0,
        commission: 100,
      });
      // Ledger revenue: in range VND, outside range, other currency.
      await makeLedger(t.db, {
        account: 'PLATFORM_REVENUE',
        entryType: 'PAYOUT_OUT',
        amount: 7_000,
        at: nov('12'),
      });
      await makeLedger(t.db, {
        account: 'PLATFORM_REVENUE',
        entryType: 'PAYOUT_OUT',
        amount: -1_000,
        at: nov('13'),
      });
      await makeLedger(t.db, {
        account: 'PLATFORM_REVENUE',
        entryType: 'PAYOUT_OUT',
        amount: 99_000,
        at: vn('2026-12-01T00:00'),
      });
      await makeLedger(t.db, {
        account: 'PLATFORM_REVENUE',
        entryType: 'PAYOUT_OUT',
        amount: 50,
        at: nov('12'),
        currency: 'USD',
      });

      const res = await get(
        '/v1/platform/analytics/summary?from=2026-11-01&to=2026-11-30',
        w.staffH,
      );
      expect(res.statusCode).toBe(200);
      const vnd = PlatformAnalyticsSummarySchema.parse(res.json());
      expect(vnd).toMatchObject({
        from: '2026-11-01',
        to: '2026-11-30',
        timeZone: 'Asia/Ho_Chi_Minh',
        currency: 'VND',
        gmv: { amount: 220_000 + 130_000 + 230_000, currency: 'VND' },
        orders: 3,
        averageOrderValue: { amount: 193_333, currency: 'VND' }, // 580 000 / 3, half-up
        platformDiscount: { amount: 5_000, currency: 'VND' },
        refunds: { amount: 230_000 + 50_000, currency: 'VND' },
        refundedSubOrders: 2,
        netGmv: { amount: 580_000 - 280_000, currency: 'VND' },
        commission: { amount: 30_000, currency: 'VND' }, // the REFUNDED sub-order earns none
        platformRevenue: { amount: 6_000, currency: 'VND' },
        activeVendors: 3,
        sellingVendors: 2,
        newCustomers: 1, // c2's first paid order is in November; c1's (Oct 20) is not
      });

      const usd = PlatformAnalyticsSummarySchema.parse(
        (
          await get(
            '/v1/platform/analytics/summary?from=2026-11-01&to=2026-11-30&currency=USD',
            w.staffH,
          )
        ).json(),
      );
      expect(usd).toMatchObject({
        currency: 'USD',
        gmv: { amount: 1000, currency: 'USD' },
        orders: 1,
        refunds: { amount: 0, currency: 'USD' },
        commission: { amount: 100, currency: 'USD' },
        platformRevenue: { amount: 50, currency: 'USD' },
        sellingVendors: 1,
      });
    });

    it('buckets days in Vietnam time (UTC+7), not UTC', async () => {
      const w = await world();
      // 23:59:59.999 on Nov 9 in Vietnam = 16:59:59.999Z; 00:00 on Nov 10 = 17:00Z on Nov 9.
      const lastOf9 = new Date('2026-11-09T16:59:59.999Z');
      const firstOf10 = new Date('2026-11-09T17:00:00.000Z');
      const endOf10 = new Date('2026-11-10T16:59:59.999Z');
      const firstOf11 = new Date('2026-11-10T17:00:00.000Z');
      for (const at of [lastOf9, firstOf10, endOf10, firstOf11]) {
        await makeSale(t.db, {
          customerId: w.c1.id,
          vendorId: w.a.vendor.id,
          variantId: w.va,
          at,
          subtotal: 100_000,
          shipping: 0,
        });
      }

      const day = PlatformAnalyticsSummarySchema.parse(
        (
          await get('/v1/platform/analytics/summary?from=2026-11-10&to=2026-11-10', w.staffH)
        ).json(),
      );
      expect(day.orders).toBe(2);
      expect(day.gmv.amount).toBe(200_000);

      const series = PlatformAnalyticsTimeseriesSchema.parse(
        (
          await get('/v1/platform/analytics/timeseries?from=2026-11-08&to=2026-11-12', w.staffH)
        ).json(),
      );
      expect(series.points.map((p) => [p.date, p.orders, p.gmv.amount])).toEqual([
        ['2026-11-08', 0, 0],
        ['2026-11-09', 1, 100_000],
        ['2026-11-10', 2, 200_000],
        ['2026-11-11', 1, 100_000],
        ['2026-11-12', 0, 0],
      ]);
    });

    it('timeseries puts refunds and revenue on their own day', async () => {
      const w = await world();
      const sale = await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at: vn('2026-11-01T09:00'),
        status: 'REFUNDED',
      });
      await makeRefund(t.db, sale, { at: vn('2026-11-03T23:30'), requestedById: w.staff.id });
      await makeLedger(t.db, {
        account: 'PLATFORM_REVENUE',
        entryType: 'PAYOUT_OUT',
        amount: 4_000,
        at: vn('2026-11-02T00:10'),
      });

      const series = PlatformAnalyticsTimeseriesSchema.parse(
        (
          await get('/v1/platform/analytics/timeseries?from=2026-11-01&to=2026-11-03', w.staffH)
        ).json(),
      );
      expect(
        series.points.map((p) => [p.gmv.amount, p.refunds.amount, p.platformRevenue.amount]),
      ).toEqual([
        [230_000, 0, 0],
        [0, 0, 4_000],
        [0, 230_000, 0],
      ]);
    });

    it('ranks shops and categories of one currency', async () => {
      const w = await world();
      const at = vn('2026-11-05T12:00');
      await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at,
        subtotal: 100_000,
        shipping: 0,
        quantity: 2,
      });
      await makeSale(t.db, {
        customerId: w.c2.id,
        vendorId: w.b.vendor.id,
        variantId: w.vb,
        at,
        subtotal: 300_000,
        shipping: 0,
      });
      await makeSale(t.db, {
        customerId: w.c2.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at,
        subtotal: 50_000,
        shipping: 0,
      });
      await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.u.vendor.id,
        variantId: w.vu,
        at,
        currency: 'USD',
        subtotal: 999_999,
      });

      const vendors = PlatformTopVendorsSchema.parse(
        (
          await get('/v1/platform/analytics/top-vendors?from=2026-11-01&to=2026-11-30', w.staffH)
        ).json(),
      );
      expect(vendors.items.map((v) => [v.displayName, v.gmv.amount, v.orders])).toEqual([
        ['Shop B', 300_000, 1],
        ['Shop A', 150_000, 2],
      ]);
      const limited = PlatformTopVendorsSchema.parse(
        (
          await get(
            '/v1/platform/analytics/top-vendors?from=2026-11-01&to=2026-11-30&limit=1',
            w.staffH,
          )
        ).json(),
      );
      expect(limited.items).toHaveLength(1);

      const categories = PlatformTopCategoriesSchema.parse(
        (
          await get(
            '/v1/platform/analytics/top-categories?from=2026-11-01&to=2026-11-30&locale=en',
            w.staffH,
          )
        ).json(),
      );
      expect(categories.items).toEqual([
        {
          categoryId: w.category.id,
          name: 'Shirts',
          slug: expect.any(String),
          itemSales: { amount: 150_000, currency: 'VND' },
          units: 3,
          orders: 2,
        },
      ]);
    });

    it('counts a refund on its first row only, even when the retry falls in the range', async () => {
      const w = await world();
      const sale = await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at: vn('2026-10-01T10:00'),
        status: 'REFUNDED',
      });
      // Failed in October, retried in November: the refund belongs to October.
      await makeRefund(t.db, sale, {
        at: vn('2026-10-31T23:50'),
        requestedById: w.staff.id,
        status: 'FAILED',
      });
      await makeRefund(t.db, sale, { at: vn('2026-11-02T09:00'), requestedById: w.staff.id });
      // A sub-order whose refund rows share one timestamp still counts once.
      const twin = await makeSale(t.db, {
        customerId: w.c2.id,
        vendorId: w.b.vendor.id,
        variantId: w.vb,
        at: vn('2026-10-01T10:00'),
        subtotal: 70_000,
        shipping: 0,
        status: 'REFUNDED',
      });
      const same = vn('2026-11-03T08:00');
      await makeRefund(t.db, twin, { at: same, requestedById: w.staff.id, status: 'FAILED' });
      await makeRefund(t.db, twin, { at: same, requestedById: w.staff.id });

      const summary = (from: string, to: string) =>
        get(`/v1/platform/analytics/summary?from=${from}&to=${to}`, w.staffH).then((res) =>
          PlatformAnalyticsSummarySchema.parse(res.json()),
        );
      expect(await summary('2026-11-01', '2026-11-30')).toMatchObject({
        refunds: { amount: 70_000, currency: 'VND' },
        refundedSubOrders: 1,
      });
      expect(await summary('2026-10-31', '2026-10-31')).toMatchObject({
        refunds: { amount: 230_000, currency: 'VND' },
        refundedSubOrders: 1,
      });
      const series = PlatformAnalyticsTimeseriesSchema.parse(
        (
          await get('/v1/platform/analytics/timeseries?from=2026-11-01&to=2026-11-03', w.staffH)
        ).json(),
      );
      expect(series.points.map((p) => p.refunds.amount)).toEqual([0, 0, 70_000]);
    });

    it('new customers: first paid order of the range, an earlier unpaid order does not count', async () => {
      const w = await world();
      // c1: cancelled in October, first paid in November → new. c2: paid in October → not new.
      for (const [customerId, at, status] of [
        [w.c1.id, vn('2026-10-10T10:00'), 'CANCELLED'],
        [w.c1.id, vn('2026-11-04T10:00'), 'PAID'],
        [w.c1.id, vn('2026-11-06T10:00'), 'PAID'],
        [w.c2.id, vn('2026-10-12T10:00'), 'PAID'],
        [w.c2.id, vn('2026-11-05T10:00'), 'PAID'],
      ] as const) {
        await makeSale(t.db, { customerId, vendorId: w.a.vendor.id, variantId: w.va, at, status });
      }
      const res = await get(
        '/v1/platform/analytics/summary?from=2026-11-01&to=2026-11-30',
        w.staffH,
      );
      expect(PlatformAnalyticsSummarySchema.parse(res.json()).newCustomers).toBe(1);
    });

    it('has range indexes for the report scans', async () => {
      const rows = await t.db.$queryRaw<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = current_schema() AND indexname = ANY(${[
          'orders_created_at_idx',
          'sub_orders_created_at_idx',
          'sub_orders_vendor_id_created_at_idx',
          'ledger_entries_account_created_at_idx',
          'refunds_created_at_idx',
        ]}::text[])
        ORDER BY indexname`;
      expect(rows.map((row) => row.indexname)).toEqual([
        'ledger_entries_account_created_at_idx',
        'orders_created_at_idx',
        'refunds_created_at_idx',
        'sub_orders_created_at_idx',
        'sub_orders_vendor_id_created_at_idx',
      ]);
    });

    it('caches a report for a short time (same answer until the key expires)', async () => {
      const w = await world();
      const url = '/v1/platform/analytics/summary?from=2026-11-01&to=2026-11-30';
      const first = PlatformAnalyticsSummarySchema.parse((await get(url, w.staffH)).json());
      expect(first.orders).toBe(0);
      await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at: vn('2026-11-05T10:00'),
      });
      expect(PlatformAnalyticsSummarySchema.parse((await get(url, w.staffH)).json()).orders).toBe(
        0,
      );
      const keys = await t.redis.keys('analytics:platform-summary:*');
      expect(keys).toHaveLength(1);
      const ttl = await t.redis.ttl(keys[0] ?? '');
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
      await t.redis.flushdb();
      expect(PlatformAnalyticsSummarySchema.parse((await get(url, w.staffH)).json()).orders).toBe(
        1,
      );
    });

    it('validates the range and the currency', async () => {
      const w = await world();
      for (const query of [
        'from=2026-11-10&to=2026-11-01',
        'from=2025-01-01&to=2026-11-30',
        'from=2026-02-30',
        'from=20261101',
        'currency=EUR',
        'limit=0',
      ]) {
        const res = await get(`/v1/platform/analytics/top-vendors?${query}`, w.staffH);
        expect([query, res.statusCode, res.json().errorCode]).toEqual([
          query,
          422,
          'common.error.validation-failed',
        ]);
      }
    });

    it('is for platform staff only', async () => {
      const w = await world();
      const customer = await t.authHeader(w.c1);
      const vendorOwner = await t.authHeader(w.a.owner);
      for (const path of ['summary', 'timeseries', 'top-vendors', 'top-categories', 'queues']) {
        expect((await get(`/v1/platform/analytics/${path}`, customer)).statusCode).toBe(403);
        expect((await get(`/v1/platform/analytics/${path}`, vendorOwner)).statusCode).toBe(403);
        expect((await get(`/v1/platform/analytics/${path}`, {})).statusCode).toBe(401);
        expect((await get(`/v1/platform/analytics/${path}`, w.staffH)).statusCode).toBe(200);
      }
    });
  });

  describe('platform queues', () => {
    it('counts exactly, beyond the 100-row list limit', async () => {
      const w = await world();
      const applicants = Array.from({ length: 103 }, () => ({
        id: ulid(),
        email: null,
        name: 'Applicant',
      }));
      await t.db.user.createMany({ data: applicants });
      await t.db.vendorApplication.createMany({
        data: applicants.map((user, i) => ({
          id: ulid(),
          applicantId: user.id,
          status: i < 101 ? 'PENDING' : 'REJECTED',
          businessLicenseUrl: `kyc/${user.id}/a.pdf`,
          taxId: '0101',
          nationalIdNumber: '0123',
          nationalIdUrl: `kyc/${user.id}/b.pdf`,
          bankName: 'VCB',
          bankAccountNumber: '0001',
          accountHolder: 'A',
        })),
      });
      const at = vn('2026-11-05T10:00');
      const sale = (status: SubOrderStatus = 'REFUNDED') =>
        makeSale(t.db, {
          customerId: w.c1.id,
          vendorId: w.a.vendor.id,
          variantId: w.va,
          at,
          status,
        });
      const by = w.staff.id;
      await makeRefund(t.db, await sale(), { at, requestedById: by, status: 'PENDING' });
      // Failed, never retried → waiting for an admin (twice failed still counts once).
      const stuck = await sale();
      await makeRefund(t.db, stuck, { at, requestedById: by, status: 'FAILED' });
      await makeRefund(t.db, stuck, { at, requestedById: by, status: 'FAILED' });
      // Failed then retried successfully → history, not work.
      const retried = await sale();
      await makeRefund(t.db, retried, { at, requestedById: by, status: 'FAILED' });
      await makeRefund(t.db, retried, { at, requestedById: by, status: 'SUCCEEDED' });
      // A failed order-level refund (duplicate payment) is its own target, even when its payment
      // id happens to equal the stuck sub-order's id (different tables, different namespaces).
      const duplicate = await sale('PAID');
      await t.db.payment.create({
        data: {
          id: stuck.subOrderId,
          orderId: duplicate.orderId,
          provider: 'VNPAY',
          status: 'CONFIRMED',
          amount: 230_000n,
          currency: 'VND',
          attemptNo: 2,
        },
      });
      await t.db.refund.create({
        data: {
          id: ulid(),
          orderId: duplicate.orderId,
          paymentId: stuck.subOrderId,
          amount: 230_000n,
          currency: 'VND',
          status: 'FAILED',
          reason: 'test',
          requestedById: by,
        },
      });

      // Withdrawals: one open per shop (partial unique index), so REQUESTED on A, APPROVED on B,
      // plus closed ones that must not count.
      const withdrawal = (vendorId: string, ownerId: string, status: WithdrawalStatus) =>
        t.db.vendorWithdrawal.create({
          data: {
            id: ulid(),
            vendorId,
            status,
            amount: 100_000n,
            currency: 'VND',
            bankName: 'Vietcombank',
            bankAccountNumber: '0011000123456',
            bankAccountHolder: 'SHOP OWNER',
            requestedById: ownerId,
          },
        });
      await withdrawal(w.a.vendor.id, w.a.owner.id, 'REQUESTED');
      await withdrawal(w.b.vendor.id, w.b.owner.id, 'APPROVED');
      for (const closed of ['PAID', 'REJECTED', 'CANCELLED'] as const) {
        await withdrawal(w.a.vendor.id, w.a.owner.id, closed);
      }

      const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
      const res = await get('/v1/platform/analytics/queues', await t.authHeader(admin));
      expect(res.statusCode).toBe(200);
      expect(PlatformQueueCountsSchema.parse(res.json())).toEqual({
        pendingApplications: 101,
        pendingRefunds: 1,
        failedRefunds: 2, // the stuck sub-order + the failed duplicate-payment refund
        openWithdrawals: 2, // REQUESTED + APPROVED; PAID / REJECTED / CANCELLED are done
      });

      // The payouts queue is PLATFORM_ADMIN only: staff get the other counts, not this one.
      const staffRes = await get('/v1/platform/analytics/queues', w.staffH);
      expect(staffRes.statusCode).toBe(200);
      expect(PlatformQueueCountsSchema.parse(staffRes.json())).toEqual({
        pendingApplications: 101,
        pendingRefunds: 1,
        failedRefunds: 2,
        openWithdrawals: null,
      });

      // An admin demoted to staff keeps an ADMIN claim in their token for up to 15 min: the DB wins.
      const demoted = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
      const stale = await get('/v1/platform/analytics/queues', {
        authorization: `Bearer ${await t.signAccessToken(demoted, ['PLATFORM_STAFF', 'PLATFORM_ADMIN'])}`,
      });
      expect(stale.statusCode).toBe(200);
      expect(PlatformQueueCountsSchema.parse(stale.json()).openWithdrawals).toBeNull();
    });
  });

  describe('vendor analytics', () => {
    /** Shop A data: two sales + a refund in November, payouts in the ledger; shop B noise. */
    async function shopData(w: Awaited<ReturnType<typeof world>>) {
      const at = vn('2026-11-05T10:00');
      await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at,
        subtotal: 200_000,
        shipping: 30_000,
        discount: 10_000,
        commission: 20_000,
        quantity: 2,
      });
      await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at,
        subtotal: 100_000,
        shipping: 0,
        commission: 10_000,
        status: 'PROCESSING',
      });
      const refunded = await makeSale(t.db, {
        customerId: w.c2.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at,
        subtotal: 80_000,
        shipping: 0,
        commission: 8_000,
        status: 'REFUNDED',
      });
      await makeRefund(t.db, refunded, { at: vn('2026-11-06T10:00'), requestedById: w.staff.id });
      await makeSale(t.db, {
        customerId: w.c2.id,
        vendorId: w.b.vendor.id,
        variantId: w.vb,
        at,
        subtotal: 5_000_000,
      });
      await makeLedger(t.db, {
        account: 'VENDOR_WALLET',
        entryType: 'PAYOUT_OUT',
        amount: 150_000,
        at: vn('2026-11-20T10:00'),
        vendorId: w.a.vendor.id,
      });
      await makeLedger(t.db, {
        account: 'VENDOR_WALLET',
        entryType: 'PAYOUT_OUT',
        amount: 777_000,
        at: vn('2026-11-20T10:00'),
        vendorId: w.b.vendor.id,
      });
    }

    const summaryUrl = '/v1/vendor/analytics/summary?from=2026-11-01&to=2026-11-30';

    it('owner sees sales and earnings of the own shop only', async () => {
      const w = await world();
      await shopData(w);
      const res = await get(summaryUrl, await t.authHeader(w.a.owner));
      expect(res.statusCode).toBe(200);
      expect(VendorAnalyticsSummarySchema.parse(res.json())).toEqual({
        from: '2026-11-01',
        to: '2026-11-30',
        timeZone: 'Asia/Ho_Chi_Minh',
        currency: 'VND',
        sales: { amount: 220_000 + 100_000 + 80_000, currency: 'VND' },
        orders: 3,
        averageOrderValue: { amount: 133_333, currency: 'VND' },
        unitsSold: 4,
        customers: 2,
        refunds: { amount: 80_000, currency: 'VND' },
        refundedOrders: 1,
        netSales: { amount: 320_000, currency: 'VND' },
        earnings: {
          commission: { amount: 30_000, currency: 'VND' },
          net: { amount: 320_000 - 30_000, currency: 'VND' },
          paidOut: { amount: 150_000, currency: 'VND' },
        },
      });
    });

    it('staff see the sales but never the wallet figures, whatever is cached', async () => {
      const w = await world();
      await shopData(w);
      const staff = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: w.a.vendor.id });
      const staffH = await t.authHeader(staff);

      const asStaff = await get(summaryUrl, staffH);
      expect(asStaff.statusCode).toBe(200);
      const body = VendorAnalyticsSummarySchema.parse(asStaff.json());
      expect(body.earnings).toBeNull();
      expect(body.sales.amount).toBe(400_000);
      expect(asStaff.body).not.toContain('paidOut');

      // The owner's (cached) copy never leaks to staff, in either order.
      expect(
        VendorAnalyticsSummarySchema.parse(
          (await get(summaryUrl, await t.authHeader(w.a.owner))).json(),
        ).earnings,
      ).not.toBeNull();
      expect(
        VendorAnalyticsSummarySchema.parse((await get(summaryUrl, staffH)).json()).earnings,
      ).toBeNull();
      // A token still claiming VENDOR_OWNER after the role became staff gets no earnings either.
      const demoted = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: w.a.vendor.id });
      const stale = {
        authorization: `Bearer ${await t.signAccessToken(demoted, ['VENDOR_OWNER'], w.a.vendor.id)}`,
      };
      const staleRes = await get(summaryUrl, stale);
      expect(staleRes.statusCode).toBe(200);
      expect(VendorAnalyticsSummarySchema.parse(staleRes.json()).earnings).toBeNull();
      // Staff cannot reach the wallet endpoints either (unchanged rule).
      expect((await get('/v1/vendor/wallet', staffH)).statusCode).toBe(403);
    });

    it('timeseries, top products and sub-order counts are scoped to the shop', async () => {
      const w = await world();
      await shopData(w);
      const h = await t.authHeader(w.a.owner);

      const series = VendorAnalyticsTimeseriesSchema.parse(
        (await get('/v1/vendor/analytics/timeseries?from=2026-11-05&to=2026-11-06', h)).json(),
      );
      expect(series.points).toEqual([
        {
          date: '2026-11-05',
          sales: { amount: 400_000, currency: 'VND' },
          orders: 3,
          refunds: { amount: 0, currency: 'VND' },
        },
        {
          date: '2026-11-06',
          sales: { amount: 0, currency: 'VND' },
          orders: 0,
          refunds: { amount: 80_000, currency: 'VND' },
        },
      ]);

      const top = VendorTopProductsSchema.parse(
        (await get('/v1/vendor/analytics/top-products?from=2026-11-01&to=2026-11-30', h)).json(),
      );
      expect(top.items).toEqual([
        {
          productId: w.productA.id,
          name: 'Shirt (vi)',
          slug: expect.any(String),
          units: 4,
          sales: { amount: 380_000, currency: 'VND' },
          orders: 3,
        },
      ]);

      await makeSale(t.db, {
        customerId: w.c1.id,
        vendorId: w.a.vendor.id,
        variantId: w.va,
        at: vn('2026-11-05T10:00'),
        status: 'AWAITING_PAYMENT',
      });
      const counts = await get('/v1/vendor/sub-orders/counts', h);
      expect(counts.statusCode).toBe(200);
      expect(VendorSubOrderCountsSchema.parse(counts.json())).toEqual({
        PAID: 1,
        PROCESSING: 1,
        SHIPPED: 0,
        DELIVERED: 0,
        COMPLETED: 0,
        REFUNDED: 1,
      });
    });

    it('defaults to the shop currency and refuses non-members', async () => {
      const w = await world();
      const usdOwner = await t.authHeader(w.u.owner);
      const res = await get('/v1/vendor/analytics/summary', usdOwner);
      expect(res.statusCode).toBe(200);
      expect(VendorAnalyticsSummarySchema.parse(res.json()).currency).toBe('USD');

      const customer = await t.authHeader(w.c1);
      for (const url of [
        summaryUrl,
        '/v1/vendor/analytics/timeseries',
        '/v1/vendor/analytics/top-products',
        '/v1/vendor/sub-orders/counts',
      ]) {
        expect((await get(url, customer)).statusCode).toBe(403);
        expect((await get(url, w.staffH)).statusCode).toBe(403);
      }
      // A removed staff member (role row gone) is refused at once, even with a valid token.
      const staff = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: w.a.vendor.id });
      const staffH = await t.authHeader(staff);
      await t.db.userRole.deleteMany({ where: { userId: staff.id, role: 'VENDOR_STAFF' } });
      expect((await get('/v1/vendor/sub-orders/counts', staffH)).statusCode).toBe(403);
    });
  });
});
