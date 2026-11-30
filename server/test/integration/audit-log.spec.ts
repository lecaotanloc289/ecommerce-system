import { Body, Controller, Module, Post, UseGuards } from '@nestjs/common';
import { AuthModule } from '../../src/auth/auth.module';
import { Roles } from '../../src/auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../../src/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../src/auth/guards/roles.guard';
import {
  createTestApp,
  makePlatformSettings,
  makeUser,
  makeVendor,
  type TestApp,
} from '../support';

/**
 * A vendor endpoint that did not exist when the audit interceptor was written: it is recorded
 * anyway (route-based), and its secret-looking fields are redacted.
 */
@Controller('vendor/audit-probe')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('VENDOR_OWNER')
class AuditProbeController {
  @Post()
  probe(@Body() body: unknown) {
    return { id: '01J9ZQ4V6N5X8Y7W3T2R1P0PRB', echoed: typeof body };
  }
}

@Module({ imports: [AuthModule], controllers: [AuditProbeController] })
class AuditProbeModule {}

let key = 0;
/** A fresh valid ULID Idempotency-Key per call. */
const idemKey = () => `01J9ZQ4V6N5X8Y7W3T2R1P${String(key++).padStart(4, '0')}`;

describe('Audit log (G10)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp({ imports: [AuditProbeModule] });
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  async function suspend(actor: { id: string }, vendorId: string, keyValue = idemKey()) {
    return t.app.inject({
      method: 'POST',
      url: `/v1/platform/vendors/${vendorId}/suspend`,
      headers: { ...(await t.authHeader(actor)), 'idempotency-key': keyValue },
      payload: { reason: 'fake goods' },
    });
  }

  it('records a successful platform mutation with actor, target, request and the body', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const { vendor } = await makeVendor(t.db);
    const res = await suspend(admin, vendor.id);
    expect(res.statusCode).toBe(200);

    const rows = await t.db.auditLog.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: admin.id,
      actorRoles: ['PLATFORM_ADMIN'],
      vendorId: null,
      action: 'platform.vendors.suspend:post',
      targetType: 'vendors',
      targetId: vendor.id,
      requestId: expect.any(String),
      ip: expect.any(String),
      metadata: {
        method: 'POST',
        route: '/v1/platform/vendors/:id/suspend',
        params: { id: vendor.id },
        body: { reason: 'fake goods' },
      },
    });
  });

  it('does not record reads, failures or idempotent replays', async () => {
    const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
    const { vendor } = await makeVendor(t.db);
    await t.app.inject({
      method: 'GET',
      url: '/v1/platform/vendors',
      headers: await t.authHeader(admin),
    });
    const keyValue = idemKey();
    expect((await suspend(admin, vendor.id, keyValue)).statusCode).toBe(200);
    const replay = await suspend(admin, vendor.id, keyValue);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    // suspending a SUSPENDED vendor → 409, not recorded
    expect((await suspend(admin, vendor.id)).statusCode).toBe(409);
    await expect(t.db.auditLog.count()).resolves.toBe(1);
  });

  it('covers new vendor endpoints automatically, scoped to the shop, with secrets redacted', async () => {
    const { vendor, owner } = await makeVendor(t.db);
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/vendor/audit-probe',
      headers: await t.authHeader(owner),
      payload: {
        note: 'keep me',
        accountNumber: '0123456789',
        bank_account: { number: '999' },
        password: 'hunter2',
        refreshToken: 'eyJ.secret',
        nested: { apiKey: 'k', otp: '654321', code: '123456', couponCode: 'SALE10' },
        coupon: { code: 'SALE10' },
        long: 'x'.repeat(600),
      },
    });
    expect(res.statusCode).toBe(201);

    const row = await t.db.auditLog.findFirstOrThrow();
    expect(row).toMatchObject({
      vendorId: vendor.id,
      action: 'vendor.audit-probe:post',
      targetType: 'audit-probe',
      targetId: '01J9ZQ4V6N5X8Y7W3T2R1P0PRB',
    });
    const stored = JSON.stringify(row.metadata);
    for (const secret of ['0123456789', '999', 'hunter2', 'eyJ.secret', '654321', '123456']) {
      expect(stored).not.toContain(secret);
    }
    expect(row.metadata).toMatchObject({
      body: {
        note: 'keep me',
        accountNumber: '[redacted]',
        bank_account: '[redacted]',
        password: '[redacted]',
        refreshToken: '[redacted]',
        nested: {
          apiKey: '[redacted]',
          otp: '[redacted]',
          code: '[redacted]',
          couponCode: 'SALE10',
        },
        coupon: { code: 'SALE10' },
        long: expect.stringMatching(/^x{500}…$/),
      },
    });
  });

  it('records a vendor create with the new record as target', async () => {
    const { vendor, owner } = await makeVendor(t.db);
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/vendor/shipping-methods',
      headers: { ...(await t.authHeader(owner)), 'idempotency-key': idemKey() },
      payload: { name: 'Express', price: { amount: 30000, currency: 'VND' }, estDays: 2 },
    });
    expect(res.statusCode).toBe(201);
    await expect(t.db.auditLog.findFirstOrThrow()).resolves.toMatchObject({
      vendorId: vendor.id,
      actorId: owner.id,
      action: 'vendor.shipping-methods:post',
      targetType: 'shipping-methods',
      targetId: res.json<{ id: string }>().id,
    });
  });

  describe('atomic audit (`inTransaction`: settings, roles, refunds, MFA reset)', () => {
    const patchSettings = async (actor: { id: string }, keyValue = idemKey()) =>
      t.app.inject({
        method: 'PATCH',
        url: '/v1/platform/settings',
        headers: { ...(await t.authHeader(actor)), 'idempotency-key': keyValue },
        payload: { holdPeriodDays: 9 },
      });

    beforeEach(() => makePlatformSettings(t.db, { holdPeriodDays: 7 }));

    it('writes exactly one row inside the action, none on a replay', async () => {
      const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
      const keyValue = idemKey();
      expect((await patchSettings(admin, keyValue)).statusCode).toBe(200);
      expect((await patchSettings(admin, keyValue)).headers['idempotent-replayed']).toBe('true');
      const grant = await t.app.inject({
        method: 'POST',
        url: `/v1/platform/users/${admin.id}/roles`,
        headers: { ...(await t.authHeader(admin)), 'idempotency-key': idemKey() },
        payload: { role: 'PLATFORM_STAFF' },
      });
      expect(grant.statusCode).toBe(200);

      const rows = await t.db.auditLog.findMany({ orderBy: { id: 'asc' } });
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({
        actorId: admin.id,
        action: 'platform.settings.update',
        targetType: 'platform-settings',
        metadata: expect.objectContaining({ body: { holdPeriodDays: 9 } }),
      });
      expect(rows[1]).toMatchObject({
        action: 'user.role.grant',
        targetType: 'user',
        targetId: admin.id,
        metadata: expect.objectContaining({
          body: { role: 'PLATFORM_STAFF' },
          result: { changed: true },
        }),
      });
    });

    it('a failing audit insert rolls the action back (no change without its audit row)', async () => {
      const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
      await t.db.$executeRawUnsafe(
        `CREATE OR REPLACE FUNCTION test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'audit store down'; END $$`,
      );
      await t.db.$executeRawUnsafe(
        `CREATE TRIGGER test_fail_audit BEFORE INSERT ON audit_logs
         FOR EACH ROW EXECUTE FUNCTION test_fail_audit()`,
      );
      try {
        expect((await patchSettings(admin)).statusCode).toBe(500);
      } finally {
        await t.db.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_fail_audit ON audit_logs');
        await t.db.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_fail_audit()');
      }
      const after = await t.db.platformSettings.findFirstOrThrow();
      expect(after.holdPeriodDays).toBe(7);
      await expect(t.db.auditLog.count()).resolves.toBe(0);
    });
  });

  describe('GET /v1/platform/audit-logs', () => {
    it('admin only; filters by action prefix, actor, target, vendor and time; cursor pages', async () => {
      const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'], name: 'Ann Admin' });
      const staff = await makeUser(t.db, { roles: ['PLATFORM_STAFF'] });
      const { vendor: a } = await makeVendor(t.db);
      const { vendor: b } = await makeVendor(t.db);
      await suspend(admin, a.id);
      await suspend(staff, b.id);
      const list = async (query: string, actor: { id: string } = admin) =>
        t.app.inject({
          method: 'GET',
          url: `/v1/platform/audit-logs${query}`,
          headers: await t.authHeader(actor),
        });

      expect((await list('', staff)).statusCode).toBe(403);
      const all = await list('?limit=1');
      expect(all.statusCode).toBe(200);
      const first = all.json<{
        items: { actorId: string; actorEmail: string }[];
        nextCursor: string;
      }>();
      expect(first.items).toHaveLength(1);
      expect(first.items[0]?.actorId).toBe(staff.id); // newest first
      expect(first.items[0]?.actorEmail).toBe(staff.email);
      const second = await list(`?limit=1&cursor=${first.nextCursor}`);
      expect(second.json()).toMatchObject({
        items: [{ actorId: admin.id, actorName: 'Ann Admin', ip: expect.any(String) }],
        nextCursor: null,
      });

      expect((await list(`?actorId=${admin.id}`)).json<{ items: unknown[] }>().items).toHaveLength(
        1,
      );
      expect(
        (await list('?action=platform.vendors')).json<{ items: unknown[] }>().items,
      ).toHaveLength(2);
      expect((await list('?action=vendor.')).json<{ items: unknown[] }>().items).toHaveLength(0);
      expect(
        (await list(`?targetType=vendors&targetId=${b.id}`)).json<{ items: unknown[] }>().items,
      ).toHaveLength(1);
      const future = new Date(Date.now() + 60_000).toISOString();
      expect(
        (await list(`?from=${encodeURIComponent(future)}`)).json<{ items: unknown[] }>().items,
      ).toHaveLength(0);
      expect((await list('?from=2026-12-02T00:00:00Z&to=2026-12-01T00:00:00Z')).statusCode).toBe(
        422,
      );
    });

    it('has no endpoint to change or delete a row', async () => {
      const admin = await makeUser(t.db, { roles: ['PLATFORM_ADMIN'] });
      for (const method of ['PUT', 'PATCH', 'DELETE'] as const) {
        const res = await t.app.inject({
          method,
          url: '/v1/platform/audit-logs/01J9ZQ4V6N5X8Y7W3T2R1P0M9K',
          headers: await t.authHeader(admin),
        });
        expect(res.statusCode).toBe(404);
      }
    });
  });

  describe('GET /v1/vendor/audit-logs', () => {
    it('an owner sees only their own shop, without emails or IPs; staff are refused', async () => {
      const { vendor, owner } = await makeVendor(t.db);
      const { owner: otherOwner } = await makeVendor(t.db);
      const staff = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: vendor.id });
      for (const actor of [owner, otherOwner]) {
        await t.app.inject({
          method: 'POST',
          url: '/v1/vendor/audit-probe',
          headers: await t.authHeader(actor),
          payload: { note: actor.id },
        });
      }

      const mine = await t.app.inject({
        method: 'GET',
        url: '/v1/vendor/audit-logs',
        headers: await t.authHeader(owner),
      });
      expect(mine.statusCode).toBe(200);
      const items = mine.json<{ items: Record<string, unknown>[] }>().items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        vendorId: vendor.id,
        actorId: owner.id,
        actorEmail: null,
        ip: null,
      });
      expect(JSON.stringify(items)).not.toContain(otherOwner.id);

      const refused = await t.app.inject({
        method: 'GET',
        url: '/v1/vendor/audit-logs',
        headers: await t.authHeader(staff),
      });
      expect(refused.statusCode).toBe(403);
    });

    it('a user who owns shop B but staffs shop A cannot read A’s log', async () => {
      const { vendor: shopA } = await makeVendor(t.db);
      const { vendor: shopB, owner } = await makeVendor(t.db);
      await t.db.userRole.create({
        data: {
          id: '01J9ZQ4V6N5X8Y7W3T2R1P0RL1',
          userId: owner.id,
          role: 'VENDOR_STAFF',
          vendorId: shopA.id,
        },
      });
      // A token whose active vendor is A while holding VENDOR_OWNER (of B)
      const token = await t.signAccessToken(owner, ['VENDOR_OWNER', 'VENDOR_STAFF'], shopA.id);
      const res = await t.app.inject({
        method: 'GET',
        url: '/v1/vendor/audit-logs',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.statusCode).toBe(403);
      expect(shopB.id).toBeTruthy();
    });
  });
});
