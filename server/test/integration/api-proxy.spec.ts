import { type TestApp, createTestApp } from '../support';

const SECRET = 'test-api-proxy-secret-0123456789abcdef';

/**
 * Rate-limit client IP behind the same-origin `/v1` proxies: Fly edge (1 trusted hop) in front of
 * the API, and in front of that either one of our proxies (presents API_PROXY_SECRET, wrote the
 * user's IP into X-Forwarded-For) or anybody calling the API host directly.
 */
describe('client IP behind the /v1 proxies', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({
      env: {
        RATE_LIMIT_MAX: '3',
        RATE_LIMIT_WINDOW: '1m',
        TRUSTED_PROXY_HOPS: '1',
        API_PROXY_SECRET: SECRET,
      },
    });
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  const FLY_EDGE = '10.255.0.1';
  /** What the Fly edge hands over: `leftmost` is whatever its peer sent, `peer` it appended itself. */
  const me = (leftmost: string, peer: string, secret?: string) =>
    t.app.inject({
      method: 'GET',
      url: '/v1/auth/me',
      remoteAddress: FLY_EDGE,
      headers: {
        'x-forwarded-for': `${leftmost}, ${peer}`,
        ...(secret !== undefined && { 'x-api-proxy-secret': secret }),
      },
    });

  it('buckets by the user IP our proxy forwarded, not by the proxy’s egress IP', async () => {
    const EGRESS = '198.51.100.7';
    for (let i = 0; i < 3; i += 1) {
      expect((await me('203.0.113.1', EGRESS, SECRET)).statusCode).toBe(401);
    }
    expect((await me('203.0.113.1', EGRESS, SECRET)).statusCode).toBe(429);

    // Another user through the same proxy egress has a bucket of their own.
    expect((await me('203.0.113.2', EGRESS, SECRET)).statusCode).toBe(401);
  });

  it.each([
    ['no secret', undefined],
    ['a wrong secret', `${SECRET}x`],
    ['an empty secret', ''],
  ])(
    'a direct caller with %s cannot pick its bucket with X-Forwarded-For',
    async (_case, secret) => {
      const CALLER = '198.51.100.8';
      for (let i = 0; i < 3; i += 1) {
        expect((await me(`203.0.113.${10 + i}`, CALLER, secret)).statusCode).toBe(401);
      }
      expect((await me('203.0.113.99', CALLER, secret)).statusCode).toBe(429);
    },
  );
});
