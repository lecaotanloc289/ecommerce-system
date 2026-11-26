import { ulid } from 'ulid';
import type * as Support from '../support';

/**
 * AppModule fixes its controllers when it is imported, from the raw environment
 * (`devLiveRoutesEnabled(process.env)`). This file therefore loads the harness — and with it
 * AppModule — only after switching the provider: `../support` is imported for its types only
 * and loaded dynamically in `beforeAll` (a static value import would be evaluated first, with
 * the `fake` default).
 */
describe('Live sessions HTTP without dev routes', () => {
  const previous = process.env.LIVE_STREAM_PROVIDER;
  let support: typeof Support;
  let t: Support.TestApp;

  beforeAll(async () => {
    process.env.LIVE_STREAM_PROVIDER = 'cloudflare';
    support = await import('../support');
    t = await support.createTestApp({
      env: {
        LIVE_STREAM_PROVIDER: 'cloudflare',
        CLOUDFLARE_STREAM_ACCOUNT_ID: 'account',
        CLOUDFLARE_STREAM_API_TOKEN: 'token',
        CLOUDFLARE_STREAM_CUSTOMER_CODE: 'customer',
        CLOUDFLARE_STREAM_WEBHOOK_SECRET: 'stream-secret',
        CLOUDFLARE_NOTIFICATIONS_WEBHOOK_SECRET: 'notifications-secret',
      },
    });
  });

  afterAll(async () => {
    process.env.LIVE_STREAM_PROVIDER = previous;
    await t?.close();
  });

  it('does not register /dev/live-sessions', async () => {
    const { owner } = await support.makeVendor(t.db);
    const res = await t.app.inject({
      method: 'POST',
      url: `/v1/dev/live-sessions/${ulid()}/encoder`,
      headers: await t.authHeader(owner),
      payload: { connected: true },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ errorCode: 'common.error.not-found', params: {} });
  });

  it('still serves the vendor live routes', async () => {
    const { owner } = await support.makeVendor(t.db);
    const res = await t.app.inject({
      method: 'GET',
      url: '/v1/vendor/live-sessions',
      headers: await t.authHeader(owner),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });
});
