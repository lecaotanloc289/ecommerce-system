import {
  AccountExportSchema,
  MeResponseSchema,
  PlatformUserDetailSchema,
  PlatformUserPageSchema,
  type SubOrderStatus,
  TERMS_VERSION,
  VendorApplicationDetailSchema,
} from '@repo/core';
import { ulid } from 'ulid';
import { AuthService } from '../../src/auth/auth.service';
import { TokenService } from '../../src/auth/token.service';
import { UserAccessStore } from '../../src/auth/user-access.store';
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

type User = Awaited<ReturnType<typeof makeUser>>;

const SNAPSHOT = {
  recipientName: 'Alice Nguyen',
  phone: '0901234567',
  line1: '1 Le Loi',
  line2: null,
  ward: 'Ben Nghe',
  district: 'District 1',
  city: 'Ho Chi Minh City',
  country: 'VN',
};

describe('accounts & legal (G7)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  const admin = () => makeUser(t.db, { roles: ['CUSTOMER', 'PLATFORM_ADMIN'] });

  /** Request as `user` (a real token from their DB roles) or with a raw Bearer token. */
  async function call(
    user: { id: string } | string,
    method: 'GET' | 'POST',
    url: string,
    payload?: Record<string, unknown>,
  ) {
    const auth =
      typeof user === 'string' ? { authorization: `Bearer ${user}` } : await t.authHeader(user);
    return t.app.inject({
      method,
      url: `/v1${url}`,
      headers: method === 'POST' ? { ...auth, 'idempotency-key': ulid() } : auth,
      ...(payload !== undefined && { payload }),
    });
  }

  /** A live access token (taken before any status change, like a browser holding one). */
  async function bearer(user: { id: string }): Promise<string> {
    return (await t.authHeader(user)).authorization.replace(/^Bearer /, '');
  }

  /** `POST /auth/refresh` with a fresh session of `user` started on `app`. */
  async function refreshSession(user: { id: string }, app: 'web' | 'admin' = 'web') {
    const cookie = await t.app.get(TokenService).startSession(user.id, app);
    const refresh = () =>
      t.app.inject({
        method: 'POST',
        url: '/v1/auth/refresh',
        cookies: { refresh_token: cookie },
      });
    return { cookie, refresh };
  }

  async function makeSubOrder(
    customerId: string,
    vendorId: string,
    variantId: string,
    status: SubOrderStatus,
  ) {
    const orderId = ulid();
    const subOrderId = ulid();
    await t.db.order.create({
      data: {
        id: orderId,
        customerId,
        status: status === 'AWAITING_PAYMENT' ? 'AWAITING_PAYMENT' : 'PAID',
        currency: 'VND',
        itemsTotalAmount: 100_000n,
        shippingTotalAmount: 0n,
        grandTotalAmount: 100_000n,
        idempotencyKey: ulid(),
        subOrders: {
          create: {
            id: subOrderId,
            vendorId,
            status,
            subtotalAmount: 100_000n,
            shippingAmount: 0n,
            currency: 'VND',
            shippingAddress: SNAPSHOT,
            items: {
              create: {
                id: ulid(),
                variantId,
                productTitleSnapshot: 'Basic Tee',
                variantAttributesSnapshot: {},
                unitPriceAmount: 100_000n,
                quantity: 1,
                lineTotalAmount: 100_000n,
                currency: 'VND',
              },
            },
          },
        },
      },
    });
    return { orderId, subOrderId };
  }

  /** Resolves once some backend waits on a row / advisory lock (a request queued behind a test tx). */
  async function lockWaiterQueued(): Promise<void> {
    for (let i = 0; i < 100; i += 1) {
      const [row] = await t.db.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
      if (row && row.n > 0n) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('no backend ever waited on a lock');
  }

  async function shopWithProduct() {
    const { vendor } = await makeVendor(t.db);
    const product = await makeProduct(t.db, { vendorId: vendor.id });
    return { vendor, product, variantId: product.variants[0]?.id ?? '' };
  }

  // ------------------------------------------------------------------ ban / unban

  describe('ban', () => {
    it('blocks login, refresh and live access tokens; unban restores sign-in', async () => {
      const boss = await admin();
      const customer = await makeUser(t.db);
      await t.db.oAuthIdentity.create({
        data: {
          id: ulid(),
          userId: customer.id,
          provider: 'GOOGLE',
          providerUserId: 'g-banned',
          emailVerified: true,
        },
      });
      const live = await bearer(customer);
      const session = await refreshSession(customer);

      const ban = await call(boss, 'POST', `/platform/users/${customer.id}/ban`, {
        reason: 'fraud',
      });
      expect(ban.statusCode).toBe(200);
      const banned = PlatformUserDetailSchema.parse(ban.json());
      expect(banned).toMatchObject({
        status: 'BANNED',
        bannedReason: 'fraud',
        bannedById: boss.id,
        bannedByName: boss.name,
      });
      expect(banned.bannedAt).not.toBeNull();
      // Every session of the user was revoked at once (T11.5 session index), not at its next use.
      expect(await t.app.get(TokenService).listSessions(customer.id)).toEqual([]);

      // Live access token → 403 without touching the DB (Redis flag).
      const me = await call(live, 'GET', '/auth/me');
      expect(me.statusCode).toBe(403);
      expect(me.json()).toEqual({ errorCode: 'auth.error.account-banned', params: {} });
      expect(await t.redis.ttl(`auth:user-blocked:${customer.id}`)).toBeGreaterThan(
        t.env.JWT_ACCESS_TTL,
      );

      // Refresh → 403 and the family is gone.
      const refreshed = await session.refresh();
      expect(refreshed.statusCode).toBe(403);
      expect(refreshed.json()).toEqual({ errorCode: 'auth.error.account-banned', params: {} });

      // OAuth login → refused.
      const auth = t.app.get(AuthService);
      const profile = {
        provider: 'GOOGLE' as const,
        providerUserId: 'g-banned',
        email: customer.email,
        emailVerified: true,
        name: 'Banned',
        avatarUrl: null,
      };
      await expect(auth.loginWithOAuth(profile, 'web')).rejects.toMatchObject({
        code: 'auth.error.account-banned',
      });

      const unban = await call(boss, 'POST', `/platform/users/${customer.id}/unban`);
      expect(unban.statusCode).toBe(200);
      expect(PlatformUserDetailSchema.parse(unban.json())).toMatchObject({
        status: 'ACTIVE',
        bannedAt: null,
        bannedReason: null,
        bannedById: null,
      });
      expect((await call(live, 'GET', '/auth/me')).statusCode).toBe(200);
      // The banned session stays revoked; a new sign-in works.
      expect((await session.refresh()).statusCode).toBe(401);
      expect((await (await refreshSession(customer)).refresh()).statusCode).toBe(200);
      await expect(auth.loginWithOAuth(profile, 'web')).resolves.toEqual(expect.any(String));
    });

    it('refuses self-ban, banning an admin, a deleted account; staff and customers get 403', async () => {
      const boss = await admin();
      const other = await admin();
      const staff = await makeUser(t.db, { roles: ['CUSTOMER', 'PLATFORM_STAFF'] });
      const customer = await makeUser(t.db);

      const self = await call(boss, 'POST', `/platform/users/${boss.id}/ban`, { reason: 'x' });
      expect(self.statusCode).toBe(403);
      expect(self.json()).toEqual({
        errorCode: 'common.error.forbidden',
        params: { reason: 'self-ban' },
      });
      const otherAdmin = await call(boss, 'POST', `/platform/users/${other.id}/ban`, {
        reason: 'x',
      });
      expect(otherAdmin.json()).toEqual({
        errorCode: 'common.error.forbidden',
        params: { reason: 'target-is-admin' },
      });
      expect(
        (await call(staff, 'POST', `/platform/users/${customer.id}/ban`, { reason: 'x' }))
          .statusCode,
      ).toBe(403);
      expect(
        (await call(customer, 'POST', `/platform/users/${staff.id}/ban`, { reason: 'x' }))
          .statusCode,
      ).toBe(403);
      expect(
        (await call(boss, 'POST', `/platform/users/${customer.id}/ban`, { reason: '  ' }))
          .statusCode,
      ).toBe(422);
      expect(
        (await call(boss, 'POST', `/platform/users/${ulid()}/ban`, { reason: 'x' })).statusCode,
      ).toBe(404);

      await t.db.user.update({ where: { id: customer.id }, data: { status: 'DELETED' } });
      const deleted = await call(boss, 'POST', `/platform/users/${customer.id}/ban`, {
        reason: 'x',
      });
      expect(deleted.statusCode).toBe(409);
      expect(deleted.json()).toEqual({
        errorCode: 'common.error.conflict',
        params: { reason: 'account-deleted' },
      });
      // An admin may ban platform staff (only PLATFORM_ADMIN targets are protected).
      const staffBan = await call(boss, 'POST', `/platform/users/${staff.id}/ban`, {
        reason: 'abuse',
      });
      expect(staffBan.statusCode).toBe(200);
    });

    it('banning twice keeps the first ban; the list and detail show the status', async () => {
      const boss = await admin();
      const customer = await makeUser(t.db, { name: 'Ban Me' });
      await call(boss, 'POST', `/platform/users/${customer.id}/ban`, { reason: 'first' });
      const again = await call(boss, 'POST', `/platform/users/${customer.id}/ban`, {
        reason: 'second',
      });
      expect(PlatformUserDetailSchema.parse(again.json()).bannedReason).toBe('first');

      const list = PlatformUserPageSchema.parse(
        (await call(boss, 'GET', '/platform/users?q=Ban%20Me')).json(),
      );
      expect(list.items.map((u) => u.status)).toEqual(['BANNED']);
      const detail = PlatformUserDetailSchema.parse(
        (await call(boss, 'GET', `/platform/users/${customer.id}`)).json(),
      );
      expect(detail).toMatchObject({
        orderCount: 0,
        ownedVendors: [],
        termsVersion: TERMS_VERSION,
      });
    });

    it('a banned user signing in with a new provider identity gets nothing linked', async () => {
      const boss = await admin();
      const customer = await makeUser(t.db, { email: 'banned@example.com' });
      await call(boss, 'POST', `/platform/users/${customer.id}/ban`, { reason: 'fraud' });
      await expect(
        t.app.get(AuthService).loginWithOAuth(
          {
            provider: 'GOOGLE',
            providerUserId: 'g-new-identity',
            email: 'banned@example.com',
            emailVerified: true,
            name: 'Banned',
            avatarUrl: null,
          },
          'web',
        ),
      ).rejects.toMatchObject({ code: 'auth.error.account-banned' });
      expect(await t.db.oAuthIdentity.count({ where: { userId: customer.id } })).toBe(0);
      expect(await t.db.user.count({ where: { email: 'banned@example.com' } })).toBe(1);
    });

    it('a ban queued behind a deletion sees DELETED and never overwrites it', async () => {
      const boss = await admin();
      const customer = await makeUser(t.db);
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let rowLocked = (): void => undefined;
      const locked = new Promise<void>((resolve) => (rowLocked = resolve));
      // Stand-in for AccountService.deleteAccount: holds the user row lock, then anonymises.
      const deletion = t.db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM users WHERE id = ${customer.id} FOR UPDATE`;
          rowLocked();
          await gate;
          await tx.user.update({
            where: { id: customer.id },
            data: { status: 'DELETED', email: null, name: '', deletedAt: new Date() },
          });
        },
        { timeout: 15_000 },
      );
      await locked;
      const ban = call(boss, 'POST', `/platform/users/${customer.id}/ban`, { reason: 'late' });
      await lockWaiterQueued();
      release();
      await deletion;

      const res = await ban;
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({
        errorCode: 'common.error.conflict',
        params: { reason: 'account-deleted' },
      });
      const row = await t.db.user.findUniqueOrThrow({ where: { id: customer.id } });
      expect(row).toMatchObject({ status: 'DELETED', bannedAt: null, bannedReason: null });
      expect(await t.redis.get(`auth:user-blocked:${customer.id}`)).toBeNull();
    });
  });

  // ------------------------------------------------------------------ terms

  describe('terms', () => {
    it('accept-terms records the current version; a stale version is 409', async () => {
      const customer = await makeUser(t.db, { termsVersion: null });
      const before = MeResponseSchema.parse((await call(customer, 'GET', '/auth/me')).json());
      expect(before.termsAcceptedVersion).toBeNull();

      const stale = await call(customer, 'POST', '/me/accept-terms', { version: '2000-01-01' });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toEqual({
        errorCode: 'terms.error.version-mismatch',
        params: { current: TERMS_VERSION },
      });

      const ok = await call(customer, 'POST', '/me/accept-terms', { version: TERMS_VERSION });
      expect(ok.statusCode).toBe(200);
      expect(MeResponseSchema.parse(ok.json()).termsAcceptedVersion).toBe(TERMS_VERSION);
      const first = await t.db.user.findUniqueOrThrow({ where: { id: customer.id } });
      expect(first.termsAcceptedAt).not.toBeNull();

      await call(customer, 'POST', '/me/accept-terms', { version: TERMS_VERSION });
      const second = await t.db.user.findUniqueOrThrow({ where: { id: customer.id } });
      expect(second.termsAcceptedAt).toEqual(first.termsAcceptedAt);
    });

    it('checkout requires the current terms', async () => {
      await makePlatformSettings(t.db);
      const { vendor, variantId } = await shopWithProduct();
      const method = await makeShippingMethod(t.db, { vendorId: vendor.id });
      const customer = await makeUser(t.db, { termsVersion: '2000-01-01' });
      const address = await makeAddress(t.db, { userId: customer.id });
      const checkout = () =>
        call(customer, 'POST', '/orders/checkout', {
          items: [{ variantId, quantity: 1 }],
          addressId: address.id,
          shippingMethodIds: [method.id],
          provider: 'VNPAY',
        });

      const refused = await checkout();
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({
        errorCode: 'terms.error.not-accepted',
        params: { current: TERMS_VERSION },
      });
      expect(await t.db.order.count()).toBe(0);

      await call(customer, 'POST', '/me/accept-terms', { version: TERMS_VERSION });
      expect((await checkout()).statusCode).toBe(201);
    });
  });

  // ------------------------------------------------------------------ deletion

  describe('account deletion', () => {
    const remove = (user: User | string) => call(user, 'POST', '/me/delete', { confirm: true });

    it('requires confirm: true', async () => {
      const customer = await makeUser(t.db);
      expect((await call(customer, 'POST', '/me/delete', {})).statusCode).toBe(422);
      expect((await call(customer, 'POST', '/me/delete', { confirm: false })).statusCode).toBe(422);
    });

    it.each(['AWAITING_PAYMENT', 'PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] as const)(
      'is refused while a sub-order is %s',
      async (status) => {
        const { vendor, variantId } = await shopWithProduct();
        const customer = await makeUser(t.db);
        await makeSubOrder(customer.id, vendor.id, variantId, status);
        const res = await remove(customer);
        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ errorCode: 'account.error.open-orders' });
        expect((await t.db.user.findUniqueOrThrow({ where: { id: customer.id } })).status).toBe(
          'ACTIVE',
        );
      },
    );

    it('is refused with a pending refund, a shop, a pending application or a platform role', async () => {
      const { vendor, variantId } = await shopWithProduct();

      const refunded = await makeUser(t.db);
      const { orderId, subOrderId } = await makeSubOrder(
        refunded.id,
        vendor.id,
        variantId,
        'REFUNDED',
      );
      const payment = await t.db.payment.create({
        data: {
          id: ulid(),
          orderId,
          provider: 'VNPAY',
          status: 'CONFIRMED',
          amount: 100_000n,
          currency: 'VND',
        },
      });
      await t.db.refund.create({
        data: {
          id: ulid(),
          subOrderId,
          paymentId: payment.id,
          amount: 100_000n,
          currency: 'VND',
          reason: 'test',
          requestedById: refunded.id,
        },
      });
      expect((await remove(refunded)).json()).toMatchObject({
        errorCode: 'account.error.open-orders',
      });

      const { owner } = await makeVendor(t.db, { status: 'SUSPENDED' });
      expect((await remove(owner)).json()).toEqual({
        errorCode: 'account.error.owns-vendor',
        params: {},
      });

      const applicant = await makeUser(t.db);
      await t.db.vendorApplication.create({
        data: {
          id: ulid(),
          applicantId: applicant.id,
          businessLicenseUrl: `kyc/${applicant.id}/a.pdf`,
          taxId: '0312345678',
          nationalIdNumber: '079123456789',
          nationalIdUrl: `kyc/${applicant.id}/b.pdf`,
          bankName: 'VCB',
          bankAccountNumber: '0011001234567',
          accountHolder: 'A',
        },
      });
      expect((await remove(applicant)).json()).toEqual({
        errorCode: 'account.error.pending-vendor-application',
        params: {},
      });

      const staff = await makeUser(t.db, { roles: ['CUSTOMER', 'PLATFORM_STAFF'] });
      expect((await remove(staff)).json()).toEqual({
        errorCode: 'account.error.platform-role',
        params: {},
      });
    });

    it('anonymises the user, keeps orders and reviews, withdraws consent and ends every session', async () => {
      const { vendor, product, variantId } = await shopWithProduct();
      const customer = await makeUser(t.db, { name: 'Alice Nguyen', email: 'alice@example.com' });
      await t.db.user.update({
        where: { id: customer.id },
        data: { avatarUrl: 'https://example.com/a.png' },
      });
      await t.db.oAuthIdentity.create({
        data: {
          id: ulid(),
          userId: customer.id,
          provider: 'GOOGLE',
          providerUserId: 'g-alice',
          emailVerified: true,
        },
      });
      await makeAddress(t.db, { userId: customer.id });
      await t.db.cart.create({
        data: {
          id: ulid(),
          userId: customer.id,
          items: { create: { id: ulid(), variantId, quantity: 2 } },
        },
      });
      await t.db.notification.create({
        data: { id: ulid(), userId: customer.id, type: 'CRM', title: 'Hi', body: 'There' },
      });
      const { orderId, subOrderId } = await makeSubOrder(
        customer.id,
        vendor.id,
        variantId,
        'COMPLETED',
      );
      await t.db.review.create({
        data: { id: ulid(), productId: product.id, authorId: customer.id, subOrderId, rating: 5 },
      });
      // Marketing consent given earlier; a THANK_YOU automation message still scheduled.
      await t.db.customerVendorPreference.create({
        data: {
          userId: customer.id,
          vendorId: vendor.id,
          marketingOptInAt: new Date(Date.now() - 86_400_000),
          marketingOptInSource: 'STOREFRONT',
          unsubscribeTokenHash: `hash-${ulid()}`,
        },
      });
      const message = await t.db.crmMessage.create({
        data: {
          id: ulid(),
          vendorId: vendor.id,
          userId: customer.id,
          kind: 'SERVICE',
          automationKind: 'THANK_YOU',
          subOrderId,
          channels: ['IN_APP'],
          scheduledFor: new Date(Date.now() + 86_400_000),
        },
      });
      const zalo = await t.db.zaloMessage.create({
        data: {
          id: ulid(),
          vendorId: vendor.id,
          subOrderId,
          event: 'AFTER_DELIVERY',
          scheduledAt: new Date(Date.now() + 3_600_000),
        },
      });
      await t.db.vendorCustomer.create({
        data: { vendorId: vendor.id, userId: customer.id, tags: ['vip'] },
      });
      await t.db.vendorCustomerNote.create({
        data: { id: ulid(), vendorId: vendor.id, userId: customer.id, body: 'likes red' },
      });
      const live = await bearer(customer);
      const session = await refreshSession(customer);

      const res = await remove(customer);
      expect(res.statusCode).toBe(204);
      // Every session of the user was revoked at once (T11.5 session index).
      expect(await t.app.get(TokenService).listSessions(customer.id)).toEqual([]);

      const user = await t.db.user.findUniqueOrThrow({ where: { id: customer.id } });
      expect(user).toMatchObject({
        status: 'DELETED',
        email: null,
        name: '',
        avatarUrl: null,
        termsVersion: TERMS_VERSION,
      });
      expect(user.deletedAt).not.toBeNull();
      const where = { userId: customer.id };
      expect(await t.db.address.count({ where })).toBe(0);
      expect(await t.db.oAuthIdentity.count({ where })).toBe(0);
      expect(await t.db.cart.count({ where })).toBe(0);
      expect(await t.db.notification.count({ where })).toBe(0);
      expect(await t.db.userRole.count({ where })).toBe(0);
      expect(await t.db.vendorCustomer.count({ where })).toBe(0);
      expect(await t.db.vendorCustomerNote.count({ where })).toBe(0);

      // Orders and reviews stay (accounting / public reviews), the review now anonymous.
      expect(await t.db.order.count({ where: { id: orderId } })).toBe(1);
      const reviews = await t.app.inject({
        method: 'GET',
        url: `/v1/products/${product.id}/reviews`,
      });
      expect(reviews.json<{ items: { authorName: string }[] }>().items).toEqual([
        expect.objectContaining({ authorName: '*' }),
      ]);

      // Consent withdrawn with evidence; the scheduled message will never go out.
      const pref = await t.db.customerVendorPreference.findUniqueOrThrow({
        where: { userId_vendorId: { userId: customer.id, vendorId: vendor.id } },
      });
      expect(pref.marketingOptOutAt).not.toBeNull();
      expect(pref.serviceOptOutAt).not.toBeNull();
      const events = await t.db.crmConsentEvent.findMany({ where, orderBy: { id: 'asc' } });
      expect(events.map((e) => [e.action, e.source])).toEqual([
        ['MARKETING_OPT_OUT', 'ACCOUNT_DELETION'],
        ['SERVICE_OPT_OUT', 'ACCOUNT_DELETION'],
      ]);
      expect(await t.db.crmMessage.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({
        status: 'SKIPPED',
        skipReason: 'OPTED_OUT',
      });
      expect(await t.db.zaloMessage.findUniqueOrThrow({ where: { id: zalo.id } })).toMatchObject({
        status: 'SKIPPED',
        skipReason: 'customer-deleted',
      });

      // Every session ends: live token 401, refresh 401.
      const me = await call(live, 'GET', '/auth/me');
      expect(me.statusCode).toBe(401);
      expect((await session.refresh()).statusCode).toBe(401);

      // Signing in again with the same Google account creates a new, empty account.
      const fresh = await t.app.get(AuthService).resolveOAuthUser({
        provider: 'GOOGLE',
        providerUserId: 'g-alice',
        email: 'alice@example.com',
        emailVerified: true,
        name: 'Alice Nguyen',
        avatarUrl: null,
      });
      expect(fresh).not.toBe(customer.id);
      expect(await t.db.order.count({ where: { customerId: fresh } })).toBe(0);
    });

    it('erases KYC data of a rejected application and the payment IP', async () => {
      const { vendor, variantId } = await shopWithProduct();
      const customer = await makeUser(t.db);
      const reviewer = await makeUser(t.db, { roles: ['CUSTOMER', 'PLATFORM_STAFF'] });
      const application = await t.db.vendorApplication.create({
        data: {
          id: ulid(),
          applicantId: customer.id,
          status: 'REJECTED',
          businessLicenseUrl: `kyc/${customer.id}/${ulid()}.pdf`,
          taxId: '0312345678',
          nationalIdNumber: '079123456789',
          nationalIdUrl: `kyc/${customer.id}/${ulid()}.png`,
          bankName: 'VCB',
          bankAccountNumber: '0011001234567',
          accountHolder: 'Alice Nguyen',
          displayName: 'Alice Shop',
          slug: 'alice-shop',
          reviewedById: reviewer.id,
          reviewedAt: new Date(),
          rejectReason: 'blurry ID',
          sellerAgreementVersion: '2026-11-30',
        },
      });
      const { orderId } = await makeSubOrder(customer.id, vendor.id, variantId, 'COMPLETED');
      const payment = await t.db.payment.create({
        data: {
          id: ulid(),
          orderId,
          provider: 'VNPAY',
          status: 'CONFIRMED',
          amount: 100_000n,
          currency: 'VND',
          clientIp: '203.0.113.7',
        },
      });

      expect((await remove(customer)).statusCode).toBe(204);

      const erased = await t.db.vendorApplication.findUniqueOrThrow({
        where: { id: application.id },
      });
      expect(erased).toMatchObject({
        status: 'REJECTED',
        businessLicenseUrl: '',
        nationalIdUrl: '',
        taxId: '',
        nationalIdNumber: '',
        bankName: '',
        bankAccountNumber: '',
        accountHolder: '',
        displayName: null,
        slug: null,
        reviewedById: reviewer.id,
        rejectReason: 'blurry ID',
        sellerAgreementVersion: '2026-11-30',
      });
      expect(
        (await t.db.payment.findUniqueOrThrow({ where: { id: payment.id } })).clientIp,
      ).toBeNull();

      // Staff still open the (erased) application: no document links, nothing to presign.
      const detail = await call(reviewer, 'GET', `/platform/vendor-applications/${application.id}`);
      expect(detail.statusCode).toBe(200);
      expect(VendorApplicationDetailSchema.parse(detail.json())).toMatchObject({
        businessLicenseKey: null,
        nationalIdKey: null,
        businessLicenseUrl: null,
        nationalIdUrl: null,
        taxId: '',
      });
      expect(
        (await call(reviewer, 'GET', '/platform/vendor-applications?status=REJECTED')).statusCode,
      ).toBe(200);
    });

    it('a banned account cannot delete itself (deleting would lift the ban)', async () => {
      const customer = await makeUser(t.db);
      const token = await bearer(customer);
      // Banned in the DB while the Redis flag is missing (the guard fails open without it).
      await t.db.user.update({
        where: { id: customer.id },
        data: { status: 'BANNED', bannedAt: new Date(), bannedReason: 'fraud' },
      });
      const res = await remove(token);
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ errorCode: 'auth.error.account-banned', params: {} });
      expect(await t.db.user.findUniqueOrThrow({ where: { id: customer.id } })).toMatchObject({
        status: 'BANNED',
        deletedAt: null,
      });
    });

    it('a Redis error on the block flag rolls the deletion back', async () => {
      const customer = await makeUser(t.db, { email: 'keep@example.com' });
      const block = jest
        .spyOn(t.app.get(UserAccessStore), 'block')
        .mockRejectedValueOnce(new Error('redis down'));
      try {
        expect((await remove(customer)).statusCode).toBe(500);
      } finally {
        block.mockRestore();
      }
      expect(await t.db.user.findUniqueOrThrow({ where: { id: customer.id } })).toMatchObject({
        status: 'ACTIVE',
        email: 'keep@example.com',
        deletedAt: null,
      });
      expect(await t.db.userRole.count({ where: { userId: customer.id } })).toBeGreaterThan(0);

      // The retry deletes and leaves the flag set.
      expect((await remove(customer)).statusCode).toBe(204);
      expect(await t.redis.get(`auth:user-blocked:${customer.id}`)).toBe('DELETED');
    });

    it('deleting an already deleted account is a no-op', async () => {
      const customer = await makeUser(t.db);
      const token = await bearer(customer);
      expect((await remove(customer)).statusCode).toBe(204);
      await t.redis.del(`auth:user-blocked:${customer.id}`);
      // The token still claims CUSTOMER (roles were deleted); the service sees DELETED and stops.
      const again = await t.app.inject({
        method: 'POST',
        url: '/v1/me/delete',
        headers: { authorization: `Bearer ${token}`, 'idempotency-key': ulid() },
        payload: { confirm: true },
      });
      expect(again.statusCode).toBe(204);
    });
  });

  // ------------------------------------------------------------------ export

  describe('data export', () => {
    it('returns the caller’s own data as a JSON attachment and nothing of other users', async () => {
      const { vendor, product, variantId } = await shopWithProduct();
      const customer = await makeUser(t.db, { name: 'Alice', email: 'alice@example.com' });
      const other = await makeUser(t.db, { name: 'Bob', email: 'bob-secret@example.com' });
      const address = await makeAddress(t.db, { userId: customer.id });
      await makeAddress(t.db, { userId: other.id });
      const mine = await makeSubOrder(customer.id, vendor.id, variantId, 'COMPLETED');
      const theirs = await makeSubOrder(other.id, vendor.id, variantId, 'COMPLETED');
      await t.db.order.update({ where: { id: mine.orderId }, data: { zaloOptIn: true } });
      const payment = (orderId: string, clientIp: string) =>
        t.db.payment.create({
          data: {
            id: ulid(),
            orderId,
            provider: 'VNPAY',
            status: 'CONFIRMED',
            amount: 100_000n,
            currency: 'VND',
            clientIp,
          },
        });
      const myPayment = await payment(mine.orderId, '203.0.113.7');
      const theirPayment = await payment(theirs.orderId, '198.51.100.9');
      const myRefund = await t.db.refund.create({
        data: {
          id: ulid(),
          subOrderId: mine.subOrderId,
          paymentId: myPayment.id,
          amount: 100_000n,
          currency: 'VND',
          status: 'SUCCEEDED',
          reason: 'test',
          requestedById: other.id,
        },
      });
      await t.db.review.create({
        data: {
          id: ulid(),
          productId: product.id,
          authorId: customer.id,
          subOrderId: mine.subOrderId,
          rating: 4,
          body: 'nice',
        },
      });
      await t.db.review.create({
        data: {
          id: ulid(),
          productId: product.id,
          authorId: other.id,
          subOrderId: theirs.subOrderId,
          rating: 1,
        },
      });

      const res = await call(customer, 'GET', '/me/export');
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-disposition']).toBe(
        `attachment; filename="elma-account-${customer.id}.json"`,
      );
      expect(res.headers['cache-control']).toBe('no-store');
      const data = AccountExportSchema.parse(res.json());
      expect(data.profile).toMatchObject({ id: customer.id, email: 'alice@example.com' });
      expect(data.addresses.map((a) => a.id)).toEqual([address.id]);
      expect(data.orders.map((o) => o.id)).toEqual([mine.orderId]);
      expect(data.reviews).toEqual([expect.objectContaining({ rating: 4, body: 'nice' })]);
      expect(data.roles).toEqual([{ role: 'CUSTOMER', vendorId: null }]);
      expect(data.zaloOptInOrderIds).toEqual([mine.orderId]);
      expect(data.payments).toEqual([
        expect.objectContaining({
          id: myPayment.id,
          orderId: mine.orderId,
          provider: 'VNPAY',
          status: 'CONFIRMED',
          amount: { amount: 100_000, currency: 'VND' },
          clientIp: '203.0.113.7',
        }),
      ]);
      expect(data.refunds).toEqual([
        expect.objectContaining({
          id: myRefund.id,
          paymentId: myPayment.id,
          subOrderId: mine.subOrderId,
          status: 'SUCCEEDED',
        }),
      ]);
      // Nothing of Bob leaks: not his id (not even as the refund's requester), email, order, payment.
      const raw = res.body;
      for (const leak of [
        other.id,
        'bob-secret@example.com',
        theirs.orderId,
        theirPayment.id,
        '198.51.100.9',
      ]) {
        expect(raw).not.toContain(leak);
      }
    });

    it('exports every order across read batches, in id order', async () => {
      const { vendor, variantId } = await shopWithProduct();
      const customer = await makeUser(t.db);
      const ids: string[] = [];
      for (let i = 0; i < 101; i += 1) {
        ids.push((await makeSubOrder(customer.id, vendor.id, variantId, 'COMPLETED')).orderId);
      }
      const data = AccountExportSchema.parse((await call(customer, 'GET', '/me/export')).json());
      expect(data.orders.map((o) => o.id)).toEqual([...ids].sort());
    });

    it('needs a signed-in user', async () => {
      const res = await t.app.inject({ method: 'GET', url: '/v1/me/export' });
      expect(res.statusCode).toBe(401);
    });
  });
});
