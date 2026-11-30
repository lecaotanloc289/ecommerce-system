import { ulid } from 'ulid';
import {
  type TestApp,
  createTestApp,
  makeCoupon,
  makePlatformSettings,
  makeUser,
  makeVendor,
} from '../support';

interface CouponBody {
  id: string;
  scope: string;
  vendorId: string | null;
  code: string;
  status: string;
  isActive: boolean;
  redemptionCount: number;
  discountBps?: number;
  discount?: { amount: number; currency: string };
  endsAt: string;
  maxRedemptions: number | null;
}
interface ErrorBody {
  errorCode: string;
  params?: Record<string, unknown>;
}

type User = Parameters<TestApp['authHeader']>[0];

const DAY = 86_400_000;
const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString();
/** Fixed for the whole file: an edit form sends the stored start back unchanged. */
const STARTS_AT = iso(-1);

describe('coupon management (Testcontainers, T11.3)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(async () => {
    await t.reset();
    await makePlatformSettings(t.db);
  });

  async function call(
    user: User,
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    payload?: object,
    idempotencyKey: string = ulid(),
  ) {
    const headers: Record<string, string> = { ...(await t.authHeader(user)) };
    if (method !== 'GET') headers['idempotency-key'] = idempotencyKey;
    const res = await t.app.inject({
      method,
      url: `/v1${url}`,
      headers,
      ...(payload && { payload }),
    });
    const body: unknown = res.body ? res.json() : null;
    return { status: res.statusCode, body, headers: res.headers };
  }
  const asCoupon = (v: unknown) => v as CouponBody;
  const asError = (v: unknown) => v as ErrorBody;
  const admin = () => makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
  const percent = (code: string, extra: object = {}) => ({
    code,
    discountType: 'PERCENT',
    discountBps: 1000,
    minSpend: { amount: 100_000, currency: 'VND' },
    startsAt: STARTS_AT,
    endsAt: iso(30),
    ...extra,
  });
  async function redeem(couponId: string, discount = 10_000) {
    const user = await makeUser(t.db);
    await t.db.couponRedemption.create({
      data: {
        id: ulid(),
        couponId,
        userId: user.id,
        discountAmount: BigInt(discount),
        currency: 'VND',
      },
    });
  }

  describe('platform coupons', () => {
    it('creates (code uppercased, idempotent), lists with derived status and shows usage', async () => {
      const a = await admin();
      const key = ulid();
      const payload = percent(' summer10 '); // one body: the window is computed from now
      const created = await call(a, 'POST', '/platform/coupons', payload, key);
      const replay = await call(a, 'POST', '/platform/coupons', payload, key);
      expect(created.status).toBe(201);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      const coupon = asCoupon(created.body);
      expect(coupon).toMatchObject({
        scope: 'PLATFORM',
        vendorId: null,
        code: 'SUMMER10',
        status: 'ACTIVE',
        discountBps: 1000,
        redemptionCount: 0,
      });
      await call(a, 'POST', '/platform/coupons', percent('LATER', { startsAt: iso(2) }));
      await call(a, 'POST', '/platform/coupons', percent('OFF', { isActive: false }));

      const scheduled = await call(a, 'GET', '/platform/coupons?status=SCHEDULED');
      expect((scheduled.body as { items: CouponBody[] }).items.map((c) => c.code)).toEqual([
        'LATER',
      ]);
      const search = await call(a, 'GET', '/platform/coupons?q=mmer');
      expect((search.body as { items: CouponBody[] }).items.map((c) => c.code)).toEqual([
        'SUMMER10',
      ]);

      await redeem(coupon.id, 12_000);
      await redeem(coupon.id, 8_000);
      const detail = await call(a, 'GET', `/platform/coupons/${coupon.id}`);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({
        coupon: { id: coupon.id, redemptionCount: 2 },
        stats: {
          redemptionCount: 2,
          customerCount: 2,
          discountTotals: [{ amount: 20_000, currency: 'VND' }],
        },
      });
    });

    it('validates the body (union on discountType) and refuses clashing codes in any case', async () => {
      const a = await admin();
      const bad = await call(a, 'POST', '/platform/coupons', { ...percent('X'), discountBps: 0 });
      expect(bad.status).toBe(422);
      const window = await call(a, 'POST', '/platform/coupons', percent('Y', { endsAt: iso(-2) }));
      expect(window.status).toBe(422);

      await makeCoupon(t.db, { scope: 'PLATFORM', code: 'TAKEN' });
      const clash = await call(a, 'POST', '/platform/coupons', percent('taken'));
      expect(clash.status).toBe(409);
      expect(asError(clash.body)).toEqual({
        errorCode: 'common.error.conflict',
        params: { field: 'code' },
      });
      const other = asCoupon((await call(a, 'POST', '/platform/coupons', percent('OTHER'))).body);
      const rename = await call(a, 'PUT', `/platform/coupons/${other.id}`, percent('Taken'));
      expect(rename.status).toBe(409);
    });

    it('lets a platform code exist next to shop coupons with that code (shops cannot squat it)', async () => {
      const a = await admin();
      const { vendor } = await makeVendor(t.db);
      await makeCoupon(t.db, { scope: 'VENDOR', vendorId: vendor.id, code: 'TET2027' });
      const created = await call(a, 'POST', '/platform/coupons', percent('tet2027'));
      expect(created.status).toBe(201);
      expect(asCoupon(created.body)).toMatchObject({ scope: 'PLATFORM', code: 'TET2027' });
    });

    it('refuses a cap below the uses already counted once redeemed', async () => {
      const a = await admin();
      const coupon = asCoupon((await call(a, 'POST', '/platform/coupons', percent('CAPPED'))).body);
      const url = `/platform/coupons/${coupon.id}`;
      await redeem(coupon.id);
      await redeem(coupon.id);
      const below = await call(a, 'PUT', url, percent('CAPPED', { maxRedemptions: 1 }));
      expect(below.status).toBe(422);
      expect(asError(below.body)).toEqual({
        errorCode: 'common.error.validation-failed',
        params: { field: 'maxRedemptions', min: 2 },
      });
      // Capping exactly at the uses counted stops the coupon without rewriting history.
      const exact = await call(a, 'PUT', url, percent('CAPPED', { maxRedemptions: 2 }));
      expect(exact.status).toBe(200);
      expect(asCoupon(exact.body)).toMatchObject({ maxRedemptions: 2, redemptionCount: 2 });
    });

    it('treats a coupon whose only orders were cancelled unpaid as unused again', async () => {
      const a = await admin();
      const coupon = asCoupon((await call(a, 'POST', '/platform/coupons', percent('RETRY'))).body);
      await redeem(coupon.id);
      // The cancellation contract deletes the order's redemptions.
      await t.db.couponRedemption.deleteMany({ where: { couponId: coupon.id } });
      const edited = await call(
        a,
        'PUT',
        `/platform/coupons/${coupon.id}`,
        percent('RETRY', { discountBps: 2000 }),
      );
      expect(edited.status).toBe(200);
      expect(asCoupon(edited.body)).toMatchObject({ discountBps: 2000, redemptionCount: 0 });
    });

    it('freezes the value of a used coupon but lets its end date, limits and switch change', async () => {
      const a = await admin();
      const coupon = asCoupon((await call(a, 'POST', '/platform/coupons', percent('FROZEN'))).body);
      const url = `/platform/coupons/${coupon.id}`;
      // Unused: anything may change.
      expect((await call(a, 'PUT', url, percent('FROZEN', { discountBps: 1500 }))).status).toBe(
        200,
      );

      await redeem(coupon.id);
      const value = await call(a, 'PUT', url, percent('FROZEN', { discountBps: 2000 }));
      expect(value.status).toBe(409);
      expect(asError(value.body)).toMatchObject({
        errorCode: 'coupon.error.in-use',
        params: { field: 'discountValue' },
      });
      const code = await call(a, 'PUT', url, percent('RENAMED', { discountBps: 1500 }));
      expect(asError(code.body).params).toMatchObject({ field: 'code' });
      const minSpend = await call(
        a,
        'PUT',
        url,
        percent('FROZEN', { discountBps: 1500, minSpend: null }),
      );
      expect(asError(minSpend.body).params).toMatchObject({ field: 'minSpendAmount' });

      const safe = await call(
        a,
        'PUT',
        url,
        percent('frozen', {
          discountBps: 1500,
          endsAt: iso(60),
          maxRedemptions: 50,
          isActive: false,
        }),
      );
      expect(safe.status).toBe(200);
      expect(asCoupon(safe.body)).toMatchObject({
        maxRedemptions: 50,
        isActive: false,
        status: 'DISABLED',
        redemptionCount: 1,
      });
      const on = await call(a, 'POST', `${url}/activate`);
      expect(asCoupon(on.body)).toMatchObject({ isActive: true, status: 'ACTIVE' });
      const row = await t.db.coupon.findUniqueOrThrow({ where: { id: coupon.id } });
      expect(row.discountValue).toBe(1500n);
    });

    it('lets a used legacy coupon be extended when its currency is only implicit', async () => {
      const a = await admin();
      // A bare PERCENT coupon stored with a currency (like the seed's VENDORA5), and a FIXED one
      // stored without any (shown in the platform default currency).
      const bare = await makeCoupon(t.db, { code: 'BARE5', discountValue: 500, currency: 'VND' });
      const legacy = await makeCoupon(t.db, {
        code: 'LEGACY',
        discountType: 'FIXED',
        discountValue: 20_000,
        currency: null,
      });
      await redeem(bare.id);
      await redeem(legacy.id);
      const window = { startsAt: bare.startsAt.toISOString(), endsAt: iso(90) };

      const extended = await call(a, 'PUT', `/platform/coupons/${bare.id}`, {
        code: 'BARE5',
        discountType: 'PERCENT',
        discountBps: 500,
        ...window,
      });
      expect(extended.status).toBe(200);
      expect((await t.db.coupon.findUniqueOrThrow({ where: { id: bare.id } })).currency).toBe(
        'VND',
      );

      const fixed = await call(a, 'PUT', `/platform/coupons/${legacy.id}`, {
        code: 'LEGACY',
        discountType: 'FIXED',
        discount: { amount: 20_000, currency: 'VND' },
        startsAt: legacy.startsAt.toISOString(),
        endsAt: iso(90),
      });
      expect(fixed.status).toBe(200);
      // A real currency change is still refused.
      const usd = await call(a, 'PUT', `/platform/coupons/${legacy.id}`, {
        code: 'LEGACY',
        discountType: 'FIXED',
        discount: { amount: 20_000, currency: 'USD' },
        startsAt: legacy.startsAt.toISOString(),
        endsAt: iso(90),
      });
      expect(asError(usd.body)).toMatchObject({
        errorCode: 'coupon.error.in-use',
        params: { field: 'currency' },
      });
    });

    it('is admin only for writes; staff read; vendor coupons are not reachable here', async () => {
      const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
      const { vendor } = await makeVendor(t.db);
      const vendorCoupon = await makeCoupon(t.db, { scope: 'VENDOR', vendorId: vendor.id });
      expect((await call(staff, 'GET', '/platform/coupons')).status).toBe(200);
      expect((await call(staff, 'POST', '/platform/coupons', percent('NOPE'))).status).toBe(403);
      const foreign = await call(staff, 'GET', `/platform/coupons/${vendorCoupon.id}`);
      expect(foreign.status).toBe(404);
      expect(asError(foreign.body).errorCode).toBe('coupon.error.not-found');
    });
  });

  describe('vendor coupons', () => {
    it('owner creates in the wallet currency; codes are unique per shop only', async () => {
      const { vendor, owner } = await makeVendor(t.db);
      const { owner: otherOwner } = await makeVendor(t.db);
      const fixed = {
        code: 'SHOP20K',
        discountType: 'FIXED',
        discount: { amount: 20_000, currency: 'VND' },
        startsAt: iso(-1),
        endsAt: iso(10),
      };
      const created = await call(owner, 'POST', '/vendor/coupons', fixed);
      expect(created.status).toBe(201);
      expect(asCoupon(created.body)).toMatchObject({
        scope: 'VENDOR',
        vendorId: vendor.id,
        discount: { amount: 20_000, currency: 'VND' },
      });
      // Same code in another shop is fine; in the same shop (any case) it is not.
      expect((await call(otherOwner, 'POST', '/vendor/coupons', fixed)).status).toBe(201);
      expect((await call(owner, 'POST', '/vendor/coupons', fixed)).status).toBe(409);
      expect(
        (await call(owner, 'POST', '/vendor/coupons', { ...fixed, code: 'shop20k' })).status,
      ).toBe(409);

      const usd = await call(owner, 'POST', '/vendor/coupons', {
        ...fixed,
        code: 'USD5',
        discount: { amount: 500, currency: 'USD' },
      });
      expect(usd.status).toBe(422);
      expect(asError(usd.body).params).toMatchObject({ field: 'currency', expected: 'VND' });
    });

    it('never reveals a platform code: creating or renaming to one behaves like a free code', async () => {
      const { owner } = await makeVendor(t.db);
      // Unannounced campaigns: switched off, and scheduled for later.
      await makeCoupon(t.db, { scope: 'PLATFORM', code: 'SECRET', isActive: false });
      await makeCoupon(t.db, {
        scope: 'PLATFORM',
        code: 'NEXTWEEK',
        startsAt: new Date(Date.now() + 7 * DAY),
        endsAt: new Date(Date.now() + 14 * DAY),
      });
      await makeCoupon(t.db, { scope: 'PLATFORM', code: 'LIVE' });
      await makeCoupon(t.db, { scope: 'PLATFORM', code: 'HIDDEN', isActive: false });
      for (const code of ['secret', 'NEXTWEEK', 'Live']) {
        const res = await call(owner, 'POST', '/vendor/coupons', percent(code));
        expect(res.status).toBe(201);
      }
      const mine = asCoupon((await call(owner, 'POST', '/vendor/coupons', percent('FREE'))).body);
      const renamed = await call(owner, 'PUT', `/vendor/coupons/${mine.id}`, percent('hidden'));
      expect(renamed.status).toBe(200);
      expect(asCoupon(renamed.body).code).toBe('HIDDEN');
    });

    it('staff read only; another shop’s coupon is 404; a suspended shop cannot write', async () => {
      const { vendor, owner } = await makeVendor(t.db);
      const staff = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: vendor.id });
      const { vendor: other } = await makeVendor(t.db);
      const mine = await makeCoupon(t.db, { scope: 'VENDOR', vendorId: vendor.id, code: 'MINE' });
      const theirs = await makeCoupon(t.db, {
        scope: 'VENDOR',
        vendorId: other.id,
        code: 'THEIRS',
      });

      const listed = await call(staff, 'GET', '/vendor/coupons');
      expect((listed.body as { items: CouponBody[] }).items.map((c) => c.id)).toEqual([mine.id]);
      expect((await call(staff, 'POST', `/vendor/coupons/${mine.id}/deactivate`)).status).toBe(403);
      expect((await call(owner, 'GET', `/vendor/coupons/${theirs.id}`)).status).toBe(404);
      expect((await call(owner, 'POST', `/vendor/coupons/${theirs.id}/deactivate`)).status).toBe(
        404,
      );
      expect(
        (await call(owner, 'PUT', `/vendor/coupons/${theirs.id}`, percent('THEIRS'))).status,
      ).toBe(404);

      expect((await call(owner, 'POST', `/vendor/coupons/${mine.id}/deactivate`)).status).toBe(200);
      // A token minted before the suspension still carries the vendor role: the DB re-check stops it.
      const token = await t.authHeader(owner);
      await t.db.vendor.update({ where: { id: vendor.id }, data: { status: 'SUSPENDED' } });
      const suspended = await t.app.inject({
        method: 'POST',
        url: `/v1/vendor/coupons/${mine.id}/activate`,
        headers: { ...token, 'idempotency-key': ulid() },
      });
      expect(suspended.statusCode).toBe(403);
      expect(asError(suspended.json()).errorCode).toBe('vendor.error.suspended');
    });
  });
});
