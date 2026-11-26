// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onRequest } from '../functions/v1/[[path]]';

const ADMIN = 'https://elma-admin.pages.dev';
const API = 'https://elma-api-prod.fly.dev';
const SECRET = 'test-api-proxy-secret-0123456789abcdef';

interface Upstream {
  url: string;
  init: RequestInit;
  headers: Headers;
}

/** Replaces global `fetch` (what the function calls on Pages) and records the upstream request. */
function stubFetch(reply: () => Response): Upstream[] {
  const calls: Upstream[] = [];
  vi.stubGlobal('fetch', (input: URL, init: RequestInit = {}) => {
    calls.push({ url: input.href, init, headers: new Headers(init.headers) });
    return Promise.resolve(reply());
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('Pages Function /v1/[[path]]', () => {
  it('forwards an API call to API_ORIGIN with the edge-verified client IP and the proxy secret', async () => {
    const calls = stubFetch(() => Response.json({ accessToken: 't' }));
    const response = await onRequest({
      request: new Request(`${ADMIN}/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          cookie: 'refresh_token=abc',
          'cf-connecting-ip': '203.0.113.9',
          // Client-supplied: must not reach the API.
          'x-forwarded-for': '6.6.6.6',
          'x-api-proxy-secret': 'guessed',
        },
      }),
      env: { API_ORIGIN: API, API_PROXY_SECRET: SECRET },
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ accessToken: 't' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API}/v1/auth/refresh`);
    expect(calls[0]?.init).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(Object.fromEntries(calls[0]?.headers ?? [])).toEqual({
      cookie: 'refresh_token=abc',
      'x-forwarded-for': '203.0.113.9',
      'x-forwarded-host': 'elma-admin.pages.dev',
      'x-forwarded-proto': 'https',
      'x-api-proxy-secret': SECRET,
    });
  });

  it('hands the OAuth redirect and its cookies back to the browser untouched', async () => {
    const headers = new Headers({ location: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' });
    headers.append('set-cookie', 'oauth_state_admin=admin.abc; Path=/v1/auth; HttpOnly; Secure');
    headers.append('set-cookie', 'other=1; Expires=Thu, 26 Nov 2026 10:00:00 GMT');
    const calls = stubFetch(() => new Response(null, { status: 302, headers }));

    const response = await onRequest({
      request: new Request(`${ADMIN}/v1/auth/google?app=admin`),
      env: { API_ORIGIN: API },
    });

    expect(calls[0]?.url).toBe(`${API}/v1/auth/google?app=admin`);
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth?x=1',
    );
    expect(response.headers.getSetCookie()).toEqual(headers.getSetCookie());
  });

  it('answers 500 without calling anything when API_ORIGIN is not configured', async () => {
    const calls = stubFetch(() => new Response('unexpected'));
    const response = await onRequest({ request: new Request(`${ADMIN}/v1/auth/me`), env: {} });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      errorCode: 'common.error.internal',
      params: {},
    });
    expect(calls).toHaveLength(0);
  });
});
