import { afterEach, describe, expect, it, vi } from 'vitest';
import * as route from '../src/app/v1/[...path]/route';
import { browserApiOrigin } from '../src/lib/api/config';

const SHOP = 'https://elma-web-prod.example.workers.dev';
const API = 'https://elma-api-prod.fly.dev';
const SECRET = 'test-api-proxy-secret-0123456789abcdef';

interface Upstream {
  url: string;
  init: RequestInit;
  headers: Headers;
}

/** Replaces global `fetch` (what the route handler calls) and records the upstream request. */
function stubFetch(reply: () => Response): Upstream[] {
  const calls: Upstream[] = [];
  vi.stubGlobal('fetch', (input: URL, init: RequestInit = {}) => {
    calls.push({ url: input.href, init, headers: new Headers(init.headers) });
    return Promise.resolve(reply());
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('route handler /v1/[...path]', () => {
  it('handles every HTTP method with the same forwarder and is never cached', () => {
    expect(route.dynamic).toBe('force-dynamic');
    for (const method of ['HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const) {
      expect(route[method]).toBe(route.GET);
    }
  });

  it('on Workers, forwards a browser call to API_URL with the edge client IP and the proxy secret', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' });
    vi.stubEnv('API_URL', `${API}/v1`);
    vi.stubEnv('API_PROXY_SECRET', SECRET);
    const calls = stubFetch(() => Response.json({ items: [] }));

    const response = await route.PUT(
      new Request(`${SHOP}/v1/cart/items/01J9ZQ4V6N5X8Y7W3T2R1P0M9K?locale=en`, {
        method: 'PUT',
        body: '{"quantity":2}',
        headers: {
          authorization: 'Bearer token',
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.9',
          // Client-supplied: must not reach the API.
          'x-forwarded-for': '6.6.6.6',
          'x-api-proxy-secret': 'guessed',
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API}/v1/cart/items/01J9ZQ4V6N5X8Y7W3T2R1P0M9K?locale=en`);
    expect(calls[0]?.init).toMatchObject({ method: 'PUT', redirect: 'manual', duplex: 'half' });
    expect(calls[0]?.init.body).toBeInstanceOf(ReadableStream);
    expect(Object.fromEntries(calls[0]?.headers ?? [])).toMatchObject({
      authorization: 'Bearer token',
      'x-forwarded-for': '203.0.113.9',
      'x-forwarded-host': 'elma-web-prod.example.workers.dev',
      'x-api-proxy-secret': SECRET,
    });
  });

  it('off Workers (next dev / next start), does not vouch for a client-supplied CF-Connecting-IP', async () => {
    vi.stubEnv('API_URL', API);
    vi.stubEnv('API_PROXY_SECRET', SECRET);
    const calls = stubFetch(() => Response.json({ items: [] }));

    await route.GET(
      new Request(`${SHOP}/v1/cart`, {
        headers: { 'cf-connecting-ip': '6.6.6.6', 'x-forwarded-for': '6.6.6.6' },
      }),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.has('x-forwarded-for')).toBe(false);
    expect(calls[0]?.headers.has('x-api-proxy-secret')).toBe(false);
    expect(calls[0]?.headers.has('cf-connecting-ip')).toBe(false);
  });

  it('falls back to NEXT_PUBLIC_API_URL, then to the local API outside production', async () => {
    const calls = stubFetch(() => new Response(null, { status: 204 }));

    vi.stubEnv('API_URL', '');
    vi.stubEnv('NEXT_PUBLIC_API_URL', 'http://127.0.0.1:4101');
    await route.GET(new Request('http://127.0.0.1:4100/v1/health'));
    expect(calls[0]?.url).toBe('http://127.0.0.1:4101/v1/health');

    vi.stubEnv('NEXT_PUBLIC_API_URL', '');
    await route.GET(new Request('http://localhost:3000/v1/health'));
    expect(calls[1]?.url).toBe('http://localhost:3001/v1/health');
  });

  it('answers 500 instead of guessing when no API origin is configured in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('API_URL', '');
    vi.stubEnv('NEXT_PUBLIC_API_URL', '');
    const calls = stubFetch(() => new Response('unexpected'));

    const response = await route.GET(new Request(`${SHOP}/v1/auth/me`));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      errorCode: 'common.error.internal',
      params: {},
    });
    expect(calls).toHaveLength(0);
  });
});

describe('browserApiOrigin', () => {
  it('is the storefront’s own origin (relative /v1) unless NEXT_PUBLIC_API_URL names an API', () => {
    expect(browserApiOrigin(undefined)).toBe('');
    expect(browserApiOrigin('  ')).toBe('');
    expect(browserApiOrigin('http://127.0.0.1:4101/v1/')).toBe('http://127.0.0.1:4101');
  });
});
