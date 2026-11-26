import { trustedProxyHops } from '../../src/common/api-proxy';

const SECRET = 'test-api-proxy-secret-0123456789abcdef';

const withSecret = (value: string | string[]) => ({ headers: { 'x-api-proxy-secret': value } });

/** The X-Forwarded-For side (which entry `clientIp` then picks) is in integration/api-proxy.spec.ts. */
describe('trustedProxyHops', () => {
  const env = { TRUSTED_PROXY_HOPS: 1, API_PROXY_SECRET: SECRET };

  it('adds one hop only for a request carrying the proxy secret', () => {
    expect(trustedProxyHops({ headers: {} }, env)).toBe(1);
    expect(trustedProxyHops(withSecret(SECRET), env)).toBe(2);
    expect(trustedProxyHops(withSecret(SECRET), { ...env, TRUSTED_PROXY_HOPS: 0 })).toBe(1);
  });

  it.each([
    ['wrong', 'nope'],
    ['a prefix of the secret', SECRET.slice(0, -1)],
    ['empty', ''],
    ['sent twice', [SECRET, SECRET]],
  ])('adds none when the presented secret is %s', (_case, value) => {
    expect(trustedProxyHops(withSecret(value), env)).toBe(1);
  });

  it('never adds a hop while API_PROXY_SECRET is unset', () => {
    const unset = { TRUSTED_PROXY_HOPS: 1, API_PROXY_SECRET: undefined };
    expect(trustedProxyHops(withSecret(''), unset)).toBe(1);
    expect(trustedProxyHops(withSecret('undefined'), unset)).toBe(1);
  });
});
