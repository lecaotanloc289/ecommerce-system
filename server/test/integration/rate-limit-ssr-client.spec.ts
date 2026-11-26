import { SSR_CLIENT_IP_HEADER, SSR_CLIENT_KEY_HEADER } from '../../src/common/rate-limit';
import { type TestApp, createTestApp } from '../support';

/**
 * Trusted SSR client (decision H4): the storefront Worker calls the API from ONE egress IP for
 * every visitor. With the shared `SSR_CLIENT_KEY` it may name the end user's IP and is then
 * limited per that IP; in every other case the request is keyed by `clientIp()` as before.
 */
const KEY = 'test-ssr-client-key-0123456789abcdef';
const LIMITS = {
  RATE_LIMIT_MAX: '3',
  RATE_LIMIT_STRICT_MAX: '2',
  RATE_LIMIT_WINDOW: '1m',
  TRUSTED_PROXY_HOPS: '1',
};
const PROXY = '10.255.0.1';
/** The storefront Worker's egress address, as the edge proxy reports it (last XFF entry). */
const SSR_EGRESS = '198.51.100.7';

interface Caller {
  /** Address the edge proxy saw (default: the storefront's egress IP). */
  from?: string;
  /** `undefined` = header not sent. */
  key?: string | undefined;
  userIp?: string | undefined;
}

function request(t: TestApp, { from = SSR_EGRESS, key, userIp }: Caller) {
  // Any non-exempt route counts against the default bucket; unauthenticated /me answers 401.
  return t.app.inject({
    method: 'GET',
    url: '/v1/auth/me',
    remoteAddress: PROXY,
    headers: {
      'x-forwarded-for': from,
      ...(key !== undefined && { [SSR_CLIENT_KEY_HEADER]: key }),
      ...(userIp !== undefined && { [SSR_CLIENT_IP_HEADER]: userIp }),
    },
  });
}

/** Sends `count` requests and returns their status codes. */
async function statuses(t: TestApp, count: number, caller: (i: number) => Caller) {
  const codes: number[] = [];
  for (let i = 0; i < count; i += 1) codes.push((await request(t, caller(i))).statusCode);
  return codes;
}

describe('rate limit — trusted SSR client (SSR_CLIENT_KEY set)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ env: { ...LIMITS, SSR_CLIENT_KEY: KEY } });
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  it('right key + user IP → one bucket per end-user IP, not per SSR egress IP', async () => {
    const alice = { key: KEY, userIp: '203.0.113.10' };
    expect(await statuses(t, 4, () => alice)).toEqual([401, 401, 401, 429]);

    // Another visitor rendered by the same Worker is unaffected…
    expect((await request(t, { key: KEY, userIp: '203.0.113.11' })).statusCode).toBe(401);
    // …and so is the egress IP's own bucket (nothing above was counted against it).
    expect(await statuses(t, 3, () => ({}))).toEqual([401, 401, 401]);
  });

  it("counts SSR calls in the same bucket as that user's direct calls", async () => {
    const userIp = '203.0.113.12';
    expect(await statuses(t, 2, () => ({ key: KEY, userIp }))).toEqual([401, 401]);
    expect((await request(t, { from: userIp })).statusCode).toBe(401);
    expect((await request(t, { from: userIp })).statusCode).toBe(429);
    expect((await request(t, { key: KEY, userIp })).statusCode).toBe(429);
  });

  it('normalises the vouched IP like a socket address (IPv4-mapped IPv6)', async () => {
    expect(await statuses(t, 3, () => ({ key: KEY, userIp: '::ffff:203.0.113.13' }))).toEqual([
      401, 401, 401,
    ]);
    expect((await request(t, { key: KEY, userIp: '203.0.113.13' })).statusCode).toBe(429);
  });

  it.each([
    ['wrong key of the same length', `${KEY.slice(0, -1)}X`],
    ['shorter key', KEY.slice(0, -1)],
    ['longer key', `${KEY}0`],
    ['empty key', ''],
    ['no key header', undefined],
  ])('%s → the IP header is ignored (bucket = connecting IP)', async (_name, key) => {
    // A different "user IP" on every request must not open a fresh bucket.
    const codes = await statuses(t, 4, (i) => ({ key, userIp: `203.0.113.${20 + i}` }));
    expect(codes).toEqual([401, 401, 401, 429]);
  });

  it.each([
    ['missing', undefined],
    ['not an IP', 'not-an-ip'],
    ['an address list', '203.0.113.30, 203.0.113.31'],
  ])('right key but user IP %s → falls back to the connecting IP', async (_name, userIp) => {
    expect(await statuses(t, 4, () => ({ key: KEY, userIp }))).toEqual([401, 401, 401, 429]);
  });

  it('applies to strict buckets too', async () => {
    const logout = (userIp: string) =>
      t.app.inject({
        method: 'POST',
        url: '/v1/auth/logout',
        remoteAddress: PROXY,
        headers: {
          'x-forwarded-for': SSR_EGRESS,
          [SSR_CLIENT_KEY_HEADER]: KEY,
          [SSR_CLIENT_IP_HEADER]: userIp,
        },
      });
    expect((await logout('203.0.113.40')).statusCode).toBe(204);
    expect((await logout('203.0.113.40')).statusCode).toBe(204);
    expect((await logout('203.0.113.40')).statusCode).toBe(429);
    expect((await logout('203.0.113.41')).statusCode).toBe(204);
  });
});

describe('rate limit — no SSR_CLIENT_KEY configured', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ env: LIMITS });
  });
  afterAll(() => t.close());
  beforeEach(() => t.reset());

  it.each([
    ['any key', KEY],
    ['an empty key', ''],
    ['no key', undefined],
  ])('ignores a forged user-IP header sent with %s', async (_name, key) => {
    const codes = await statuses(t, 4, (i) => ({ key, userIp: `203.0.113.${50 + i}` }));
    expect(codes).toEqual([401, 401, 401, 429]);
  });
});
