import { ulid } from 'ulid';
import {
  type TestApp,
  createTestApp,
  makePlatformSettings,
  makeUser,
  makeVendor,
} from '../support';

interface Profile {
  id: string;
  slug: string;
  displayName: string;
  logoUrl: string | null;
  bannerUrl: string | null;
  description: string | null;
  returnPolicy: { vi: string | null; en: string | null };
  shippingPolicy: { vi: string | null; en: string | null };
  supportHours: string | null;
}
interface ErrorBody {
  errorCode: string;
  params?: Record<string, unknown>;
}

type User = Parameters<TestApp['authHeader']>[0];

describe('vendor shop profile (Testcontainers, T11.3)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(async () => {
    await t.reset();
    await makePlatformSettings(t.db);
  });

  async function call(user: User, method: 'GET' | 'PUT', payload?: object, key: string = ulid()) {
    const headers: Record<string, string> = { ...(await t.authHeader(user)) };
    if (method === 'PUT') headers['idempotency-key'] = key;
    const res = await t.app.inject({
      method,
      url: '/v1/vendor/profile',
      headers,
      ...(payload && { payload }),
    });
    return { status: res.statusCode, body: res.json<unknown>(), headers: res.headers };
  }
  const asProfile = (v: unknown) => v as Profile;
  const mediaKey = (vendorId: string) => `media/vendors/${vendorId}/${ulid()}.webp`;
  const update = (extra: object = {}) => ({
    displayName: ' Tiệm Gốm ',
    description: 'Gốm thủ công',
    returnPolicy: { vi: 'Đổi trả trong 7 ngày', en: null },
    shippingPolicy: { vi: 'Giao trong 3 ngày', en: 'Ships within 3 days' },
    supportHours: '8:00–17:00, T2–T7',
    ...extra,
  });

  it('owner reads and replaces the profile; images come from own upload keys', async () => {
    const { vendor, owner } = await makeVendor(t.db);
    const initial = await call(owner, 'GET');
    expect(initial.status).toBe(200);
    expect(asProfile(initial.body)).toMatchObject({
      id: vendor.id,
      slug: vendor.slug,
      bannerUrl: null,
      returnPolicy: { vi: null, en: null },
      supportHours: null,
    });

    const logoKey = mediaKey(vendor.id);
    const bannerKey = mediaKey(vendor.id);
    const key = ulid();
    const saved = await call(owner, 'PUT', update({ logoKey, bannerKey, slug: 'hijack' }), key);
    expect(saved.status).toBe(200);
    const replay = await call(owner, 'PUT', update({ logoKey, bannerKey, slug: 'hijack' }), key);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const profile = asProfile(saved.body);
    expect(profile).toMatchObject({
      slug: vendor.slug, // unknown body keys are stripped: the slug never changes
      displayName: 'Tiệm Gốm',
      returnPolicy: { vi: 'Đổi trả trong 7 ngày', en: null },
      supportHours: '8:00–17:00, T2–T7',
    });
    expect(profile.logoUrl).toMatch(new RegExp(`${logoKey}$`));
    expect(profile.bannerUrl).toMatch(new RegExp(`${bannerKey}$`));

    // Omitted keys keep the images; null removes one; blank texts clear.
    const kept = await call(owner, 'PUT', update({ bannerKey: null, description: '  ' }));
    expect(asProfile(kept.body)).toMatchObject({
      logoUrl: profile.logoUrl,
      bannerUrl: null,
      description: null,
    });
  });

  it('shows the banner and the policies (en falls back to vi) on the public shop page', async () => {
    const { vendor, owner } = await makeVendor(t.db);
    const bannerKey = mediaKey(vendor.id);
    expect((await call(owner, 'PUT', update({ bannerKey }))).status).toBe(200);

    const en = await t.app.inject({ method: 'GET', url: `/v1/vendors/${vendor.slug}?locale=en` });
    expect(en.statusCode).toBe(200);
    expect(en.json()).toMatchObject({
      displayName: 'Tiệm Gốm',
      returnPolicy: 'Đổi trả trong 7 ngày',
      shippingPolicy: 'Ships within 3 days',
      supportHours: '8:00–17:00, T2–T7',
    });
    expect(en.json<{ bannerUrl: string }>().bannerUrl).toMatch(new RegExp(`${bannerKey}$`));
    const vi = await t.app.inject({ method: 'GET', url: `/v1/vendors/${vendor.slug}?locale=vi` });
    expect(vi.json()).toMatchObject({ shippingPolicy: 'Giao trong 3 ngày' });
  });

  it('refuses another shop’s key, staff, and a suspended shop', async () => {
    const { vendor, owner } = await makeVendor(t.db);
    const { vendor: other } = await makeVendor(t.db);
    const foreign = await call(owner, 'PUT', update({ bannerKey: mediaKey(other.id) }));
    expect(foreign.status).toBe(422);
    expect((foreign.body as ErrorBody).errorCode).toBe('upload.error.invalid-key');
    const kyc = await call(owner, 'PUT', update({ logoKey: `kyc/${owner.id}/${ulid()}.jpg` }));
    expect(kyc.status).toBe(422);

    const staff = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: vendor.id });
    expect((await call(staff, 'GET')).status).toBe(403);
    expect((await call(staff, 'PUT', update())).status).toBe(403);
    expect((await t.db.vendor.findUniqueOrThrow({ where: { id: vendor.id } })).displayName).toBe(
      'Test Vendor',
    );

    const token = await t.authHeader(owner);
    await t.db.vendor.update({ where: { id: vendor.id }, data: { status: 'SUSPENDED' } });
    const suspended = await t.app.inject({
      method: 'PUT',
      url: '/v1/vendor/profile',
      headers: { ...token, 'idempotency-key': ulid() },
      payload: update(),
    });
    expect(suspended.statusCode).toBe(403);
    expect(suspended.json<ErrorBody>().errorCode).toBe('vendor.error.suspended');
  });

  it('presigns a vendor-banner upload into the shop media folder', async () => {
    const { vendor, owner } = await makeVendor(t.db);
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/uploads/presign',
      headers: await t.authHeader(owner),
      payload: { purpose: 'vendor-banner', contentType: 'image/webp', size: 1024 },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ key: string }>().key).toMatch(
      new RegExp(`^media/vendors/${vendor.id}/[0-9A-Z]{26}\\.webp$`),
    );
  });
});
