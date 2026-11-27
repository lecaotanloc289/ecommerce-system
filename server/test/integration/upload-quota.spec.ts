import {
  KYC_PRESIGN_DAILY_LIMIT,
  MEDIA_PRESIGN_DAILY_LIMIT,
} from '../../src/storage/storage.constants';
import { type TestApp, createTestApp, makeUser, makeVendor } from '../support';

/**
 * Per-owner presign quota (Redis, 24h window). The S3 client is lazy and signing is local, so
 * the dummy S3 env of the harness is enough — nothing is uploaded here.
 */
describe('POST /v1/uploads/presign quota', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  const presign = (headers: { authorization: string }, payload: object) =>
    t.app.inject({ method: 'POST', url: '/v1/uploads/presign', headers, payload });
  const kyc = { purpose: 'kyc', contentType: 'application/pdf', size: 10 * 1024 * 1024 };
  const image = { purpose: 'product-image', contentType: 'image/png', size: 1024 };

  it('caps kyc presigns per user per day; another user is unaffected', async () => {
    const abuser = await t.authHeader(await makeUser(t.db));
    for (let i = 0; i < KYC_PRESIGN_DAILY_LIMIT; i += 1) {
      expect((await presign(abuser, kyc)).statusCode).toBe(200);
    }

    const refused = await presign(abuser, kyc);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({
      errorCode: 'upload.error.quota-exceeded',
      params: { limit: KYC_PRESIGN_DAILY_LIMIT },
    });
    // One counter per owner, and it expires (fixed 24h window).
    const keys = await t.redis.keys('upload:quota:*');
    expect(keys).toHaveLength(1);
    expect(await t.redis.ttl(keys[0] ?? '')).toBeGreaterThan(0);

    const other = await t.authHeader(await makeUser(t.db));
    expect((await presign(other, kyc)).statusCode).toBe(200);
  });

  it('does not count refused (invalid) requests', async () => {
    const user = await t.authHeader(await makeUser(t.db));
    for (let i = 0; i < KYC_PRESIGN_DAILY_LIMIT + 5; i += 1) {
      const res = await presign(user, { ...kyc, contentType: 'image/gif' });
      expect(res.statusCode).toBe(422);
    }
    expect((await presign(user, kyc)).statusCode).toBe(200);
  });

  it('caps media presigns per vendor (shared by its owner and staff)', async () => {
    const { vendor, owner } = await makeVendor(t.db);
    const staff = await makeUser(t.db, { roles: ['VENDOR_STAFF'], vendorId: vendor.id });
    const ownerAuth = await t.authHeader(owner);
    const staffAuth = await t.authHeader(staff);
    // Pre-fill the vendor's counter rather than signing hundreds of URLs.
    await t.redis.set(`upload:quota:vendor:${vendor.id}`, MEDIA_PRESIGN_DAILY_LIMIT - 1, 'EX', 60);

    expect((await presign(ownerAuth, image)).statusCode).toBe(200);
    const refused = await presign(staffAuth, image);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ errorCode: 'upload.error.quota-exceeded' });

    // The owner's own kyc quota (a user counter) is separate.
    expect((await presign(ownerAuth, kyc)).statusCode).toBe(200);
  });
});
