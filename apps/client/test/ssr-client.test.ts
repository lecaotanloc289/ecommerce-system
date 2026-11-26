import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SSR_CLIENT_IP_HEADER,
  SSR_CLIENT_KEY_HEADER,
  ssrClientHeaders,
} from '../src/lib/api/ssr-client';

const KEY = 'test-ssr-client-key-0123456789abcdef';

describe('ssrClientHeaders', () => {
  it('returns the key + visitor IP when both are present', () => {
    expect(ssrClientHeaders(KEY, '203.0.113.7')).toEqual({
      [SSR_CLIENT_KEY_HEADER]: KEY,
      [SSR_CLIENT_IP_HEADER]: '203.0.113.7',
    });
    expect(ssrClientHeaders(` ${KEY}\n`, ' 2001:db8::1 ')).toEqual({
      [SSR_CLIENT_KEY_HEADER]: KEY,
      [SSR_CLIENT_IP_HEADER]: '2001:db8::1',
    });
  });

  it('returns nothing — never the key alone — when the key or the IP is missing', () => {
    for (const ip of [null, undefined, '', '  ']) expect(ssrClientHeaders(KEY, ip)).toEqual({});
    for (const key of [undefined, '', '  ']) {
      expect(ssrClientHeaders(key, '203.0.113.7')).toEqual({});
    }
  });

  it('returns nothing for a key or an IP that cannot be a header value', () => {
    // `Headers.set()` would throw on these and fail the page; the API never accepts such a key.
    for (const key of [
      'mật-khẩu-bí-mật-của-cửa-hàng-0123456789',
      `${KEY.slice(0, 10)}\n${KEY.slice(10)}`,
      `${KEY.slice(0, 10)} ${KEY.slice(10)}`,
    ]) {
      expect(ssrClientHeaders(key, '203.0.113.7')).toEqual({});
    }
    for (const ip of ['203.0.113.7\r\nx-injected: 1', '203.0.113.7, 198.51.100.1', 'địa-chỉ']) {
      expect(ssrClientHeaders(KEY, ip)).toEqual({});
    }
  });
});

// The page request's headers, as `next/headers` would return them.
const incoming = vi.hoisted(() => ({ current: new Headers(), reads: 0 }));
vi.mock('next/headers', () => ({
  headers: () => {
    incoming.reads += 1;
    return Promise.resolve(incoming.current);
  },
}));

describe('server-side API reads (lib/api/server.ts)', () => {
  const settings = { defaultCurrency: 'VND', supportedCurrencies: ['VND'], maxCouponStack: 2 };
  let sent: Request[];

  /** Fresh module per test: its per-request `cache()` must not carry over. */
  async function readSettings(): Promise<Request> {
    vi.resetModules();
    const { getPublicSettings } = await import('../src/lib/api/server');
    await getPublicSettings();
    const request = sent.at(-1);
    if (!request) throw new Error('no API request was sent');
    return request;
  }

  beforeEach(() => {
    sent = [];
    incoming.current = new Headers();
    incoming.reads = 0;
    vi.stubEnv('API_URL', 'http://api.test');
    vi.stubGlobal('fetch', (request: Request) => {
      sent.push(request);
      return Promise.resolve(Response.json(settings));
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('sends the key + the visitor IP from CF-Connecting-IP when SSR_CLIENT_KEY is set', async () => {
    vi.stubEnv('SSR_CLIENT_KEY', KEY);
    incoming.current = new Headers({
      'cf-connecting-ip': '203.0.113.7',
      // Visitor-controlled: must never be used as the visitor IP.
      'x-forwarded-for': '198.51.100.1',
      [SSR_CLIENT_IP_HEADER]: '198.51.100.2',
    });

    const request = await readSettings();
    expect(request.url).toBe('http://api.test/v1/platform-settings/public');
    expect(request.headers.get(SSR_CLIENT_KEY_HEADER)).toBe(KEY);
    expect(request.headers.get(SSR_CLIENT_IP_HEADER)).toBe('203.0.113.7');
  });

  it('sends neither header when the page request has no CF-Connecting-IP', async () => {
    vi.stubEnv('SSR_CLIENT_KEY', KEY);
    incoming.current = new Headers({ 'x-forwarded-for': '198.51.100.1' });

    const request = await readSettings();
    expect(request.headers.has(SSR_CLIENT_KEY_HEADER)).toBe(false);
    expect(request.headers.has(SSR_CLIENT_IP_HEADER)).toBe(false);
  });

  it('a key that cannot be a header value does not break the read (no header is sent)', async () => {
    vi.stubEnv('SSR_CLIENT_KEY', 'mật-khẩu-bí-mật-của-cửa-hàng-0123456789');
    incoming.current = new Headers({ 'cf-connecting-ip': '203.0.113.7' });

    const request = await readSettings();
    expect(request.headers.has(SSR_CLIENT_KEY_HEADER)).toBe(false);
    expect(request.headers.has(SSR_CLIENT_IP_HEADER)).toBe(false);
  });

  it('without SSR_CLIENT_KEY sends neither header and never reads the request headers', async () => {
    vi.stubEnv('SSR_CLIENT_KEY', '');
    incoming.current = new Headers({ 'cf-connecting-ip': '203.0.113.7' });

    const request = await readSettings();
    expect(request.headers.has(SSR_CLIENT_KEY_HEADER)).toBe(false);
    expect(request.headers.has(SSR_CLIENT_IP_HEADER)).toBe(false);
    expect(incoming.reads).toBe(0);
  });
});
