import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_PROXY_SECRET_HEADER, proxyApiRequest } from '../src/proxy';

const APP = 'https://shop.example.com';
const API = 'https://api.example.com';
const SECRET = 'test-api-proxy-secret-0123456789abcdef';

interface Call {
  url: string;
  init: RequestInit & { duplex?: string };
  headers: Headers;
}

/** A `fetch` that records what the proxy sent upstream and answers with `reply`. */
function fakeFetch(reply: () => Response | Promise<Response> = () => new Response('ok')) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = input instanceof Request ? input.url : new URL(input).href;
    calls.push({ url, init, headers: new Headers(init.headers) });
    return reply();
  };
  return { calls, fetchImpl };
}

describe('proxyApiRequest', () => {
  it('forwards method, path and query to the configured API origin only', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const response = await proxyApiRequest(
      new Request(`${APP}/v1/products/ao-thun?locale=vi&q=a%2Fb`, { method: 'DELETE' }),
      // A path on the configured origin is ignored: the request path is the API path.
      { apiOrigin: `${API}/ignored/`, fetch: fetchImpl },
    );

    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${API}/v1/products/ao-thun?locale=vi&q=a%2Fb`);
    expect(calls[0]?.init.method).toBe('DELETE');
    expect(calls[0]?.init.redirect).toBe('manual');
  });

  it.each([
    ['the root', `${APP}/`],
    ['a page', `${APP}/vi/cart`],
    ['a look-alike prefix', `${APP}/v10/products`],
    ['a nested /v1', `${APP}/api/v1/products`],
    ['dot segments leaving /v1', `${APP}/v1/../admin`],
    ['encoded dot segments leaving /v1', `${APP}/v1/%2e%2e/admin`],
    ['a scheme-relative path', `${APP}//evil.example/v1/products`],
  ])('is not an open proxy: %s is answered 404 without any upstream call', async (_case, url) => {
    const { calls, fetchImpl } = fakeFetch();
    const response = await proxyApiRequest(new Request(url), { apiOrigin: API, fetch: fetchImpl });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      errorCode: 'common.error.not-found',
      params: {},
    });
    expect(calls).toHaveLength(0);
  });

  it('a host smuggled inside the /v1 path still goes to the API origin', async () => {
    const { calls, fetchImpl } = fakeFetch();
    await proxyApiRequest(new Request(`${APP}/v1//evil.example/x?next=https://evil.example`), {
      apiOrigin: API,
      fetch: fetchImpl,
    });
    expect(new URL(calls[0]?.url ?? '').origin).toBe(API);
    expect(calls[0]?.url).toBe(`${API}/v1//evil.example/x?next=https://evil.example`);
  });

  it.each([
    ['unset', undefined],
    ['blank', '  '],
    ['not a URL', 'api.example.com'],
    ['not http(s)', 'ftp://api.example.com'],
    ['this app itself (would loop)', APP],
  ])('answers 500 when the API origin is %s', async (_case, apiOrigin) => {
    const { calls, fetchImpl } = fakeFetch();
    const response = await proxyApiRequest(new Request(`${APP}/v1/health`), {
      apiOrigin,
      fetch: fetchImpl,
    });
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      errorCode: 'common.error.internal',
      params: {},
    });
    expect(calls).toHaveLength(0);
  });

  describe('request headers', () => {
    const incoming = () =>
      new Request(`${APP}/v1/orders/checkout`, {
        method: 'POST',
        body: '{"items":[]}',
        headers: {
          authorization: 'Bearer token',
          cookie: 'refresh_token=abc; other=1',
          'content-type': 'application/json',
          'idempotency-key': '01J9ZQ4V6N5X8Y7W3T2R1P0M9K',
          origin: APP,
          // Everything below is client-controlled and must not reach the API.
          'x-forwarded-for': '6.6.6.6, 7.7.7.7',
          'x-forwarded-host': 'evil.example',
          'x-forwarded-proto': 'gopher',
          forwarded: 'for=6.6.6.6',
          'x-real-ip': '6.6.6.6',
          'true-client-ip': '6.6.6.6',
          'fly-client-ip': '6.6.6.6',
          'cf-connecting-ip': '6.6.6.6',
          'cf-ipcountry': 'XX',
          [API_PROXY_SECRET_HEADER]: 'guessed',
          'x-ssr-client-key': 'guessed-ssr-key',
          'x-ssr-client-ip': '6.6.6.6',
          'accept-encoding': 'zstd',
          connection: 'keep-alive, x-per-hop',
          'x-per-hop': '1',
          'keep-alive': 'timeout=5',
        },
      });

    it('passes application headers through and replaces every forwarding header', async () => {
      const { calls, fetchImpl } = fakeFetch();
      await proxyApiRequest(incoming(), {
        apiOrigin: API,
        clientIp: '203.0.113.9',
        proxySecret: SECRET,
        fetch: fetchImpl,
      });

      expect(Object.fromEntries(calls[0]?.headers ?? [])).toEqual({
        authorization: 'Bearer token',
        cookie: 'refresh_token=abc; other=1',
        'content-type': 'application/json',
        'idempotency-key': '01J9ZQ4V6N5X8Y7W3T2R1P0M9K',
        origin: APP,
        'x-forwarded-for': '203.0.113.9',
        'x-forwarded-host': 'shop.example.com',
        'x-forwarded-proto': 'https',
        [API_PROXY_SECRET_HEADER]: SECRET,
      });
    });

    it.each([
      ['unknown', undefined],
      ['null', null],
      ['blank', ' '],
      ['a list (would add forged entries)', '203.0.113.9, 6.6.6.6'],
      ['not an address', 'localhost\r\nx-evil: 1'],
    ])(
      'sends no X-Forwarded-For and does not vouch with the secret when the client IP is %s',
      async (_case, clientIp) => {
        const { calls, fetchImpl } = fakeFetch();
        await proxyApiRequest(incoming(), {
          apiOrigin: API,
          clientIp,
          proxySecret: SECRET,
          fetch: fetchImpl,
        });
        expect(calls[0]?.headers.has('x-forwarded-for')).toBe(false);
        expect(calls[0]?.headers.has(API_PROXY_SECRET_HEADER)).toBe(false);
      },
    );

    it('accepts an IPv6 client address', async () => {
      const { calls, fetchImpl } = fakeFetch();
      await proxyApiRequest(incoming(), {
        apiOrigin: API,
        clientIp: '2001:db8::1',
        fetch: fetchImpl,
      });
      expect(calls[0]?.headers.get('x-forwarded-for')).toBe('2001:db8::1');
      expect(calls[0]?.headers.has(API_PROXY_SECRET_HEADER)).toBe(false);
    });
  });

  it('streams the request body instead of buffering it', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const request = new Request(`${APP}/v1/uploads`, { method: 'PUT', body: 'payload' });
    await proxyApiRequest(request, { apiOrigin: API, fetch: fetchImpl });

    expect(calls[0]?.init.body).toBeInstanceOf(ReadableStream);
    expect(calls[0]?.init.duplex).toBe('half');
    await expect(new Response(calls[0]?.init.body).text()).resolves.toBe('payload');

    const get = fakeFetch();
    await proxyApiRequest(new Request(`${APP}/v1/health`), {
      apiOrigin: API,
      fetch: get.fetchImpl,
    });
    expect(get.calls[0]?.init.body).toBeUndefined();
    expect(get.calls[0]?.init.duplex).toBeUndefined();
  });

  it('relays a redirect with Location and every Set-Cookie untouched', async () => {
    const headers = new Headers({ location: 'https://accounts.google.com/o/oauth2/v2/auth?x=1' });
    headers.append(
      'set-cookie',
      'oauth_state_web=web.abc; Max-Age=600; Path=/v1/auth; Expires=Thu, 26 Nov 2026 10:00:00 GMT; HttpOnly; Secure; SameSite=Lax',
    );
    headers.append('set-cookie', 'refresh_token=; Max-Age=0; Path=/v1/auth; HttpOnly; Secure');
    const { fetchImpl } = fakeFetch(() => new Response(null, { status: 302, headers }));

    const response = await proxyApiRequest(new Request(`${APP}/v1/auth/google?app=web`), {
      apiOrigin: API,
      fetch: fetchImpl,
    });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth?x=1',
    );
    expect(response.headers.getSetCookie()).toEqual(headers.getSetCookie());
  });

  it('relays the status, headers and body of an error response as is', async () => {
    const body = JSON.stringify({ errorCode: 'common.error.rate-limited', params: {} });
    const { fetchImpl } = fakeFetch(
      () =>
        new Response(body, {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '30' },
        }),
    );
    const response = await proxyApiRequest(new Request(`${APP}/v1/auth/me`), {
      apiOrigin: API,
      fetch: fetchImpl,
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('30');
    await expect(response.text()).resolves.toBe(body);
  });

  it('passes a streamed response (SSE) through chunk by chunk', async () => {
    const encoder = new TextEncoder();
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => (upstream = controller),
    });
    const { fetchImpl } = fakeFetch(
      () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } }),
    );

    const response = await proxyApiRequest(new Request(`${APP}/v1/live-sessions/1/events`), {
      apiOrigin: API,
      fetch: fetchImpl,
    });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const reader = response.body?.getReader();

    // The first event is readable while the upstream stream is still open.
    upstream.enqueue(encoder.encode(': connected\n\n'));
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe(': connected\n\n');
    upstream.enqueue(encoder.encode('event: chat.message\ndata: {}\n\n'));
    const second = await reader?.read();
    expect(new TextDecoder().decode(second?.value)).toBe('event: chat.message\ndata: {}\n\n');
    upstream.close();
    expect((await reader?.read())?.done).toBe(true);
  });

  it('drops the encoding headers of a body that fetch already decoded, and hop-by-hop headers', async () => {
    const { fetchImpl } = fakeFetch(
      () =>
        new Response('decoded', {
          headers: {
            'content-encoding': 'gzip',
            'content-length': '27',
            connection: 'keep-alive',
            'keep-alive': 'timeout=5',
            etag: '"abc"',
          },
        }),
    );
    const response = await proxyApiRequest(new Request(`${APP}/v1/categories`), {
      apiOrigin: API,
      fetch: fetchImpl,
    });
    expect(Object.fromEntries(response.headers)).toEqual({
      'content-type': 'text/plain;charset=UTF-8',
      etag: '"abc"',
    });
    await expect(response.text()).resolves.toBe('decoded');
  });

  it('relays a 204 without a body', async () => {
    const { fetchImpl } = fakeFetch(() => new Response(null, { status: 204 }));
    const response = await proxyApiRequest(
      new Request(`${APP}/v1/auth/logout`, { method: 'POST' }),
      { apiOrigin: API, fetch: fetchImpl },
    );
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });

  it('answers 502 when the API is unreachable or the reply cannot be relayed', async () => {
    const down: typeof fetch = () => Promise.reject(new TypeError('fetch failed'));
    const unreachable = await proxyApiRequest(new Request(`${APP}/v1/health`), {
      apiOrigin: API,
      fetch: down,
    });
    expect(unreachable.status).toBe(502);
    await expect(unreachable.json()).resolves.toEqual({
      errorCode: 'common.error.internal',
      params: {},
    });

    // What a browser-style `redirect: 'manual'` yields: an opaque redirect with status 0.
    const opaque = Object.defineProperty(new Response(null), 'status', { value: 0 });
    const { fetchImpl } = fakeFetch(() => opaque);
    const response = await proxyApiRequest(new Request(`${APP}/v1/auth/google`), {
      apiOrigin: API,
      fetch: fetchImpl,
    });
    expect(response.status).toBe(502);
  });
});

/** The same function over the real Node `fetch` against a local HTTP server standing in for the API. */
describe('proxyApiRequest over real HTTP (Node fetch)', () => {
  let server: Server;
  let api: string;
  const seen: {
    method: string | undefined;
    url: string | undefined;
    headers: IncomingMessage['headers'];
    body: string;
  }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        if (req.url?.startsWith('/v1/auth/google')) {
          res.writeHead(302, {
            location: 'https://accounts.google.com/o/oauth2/v2/auth?state=web.abc',
            'set-cookie': [
              'oauth_state_web=web.abc; Path=/v1/auth; Expires=Thu, 26 Nov 2026 10:00:00 GMT; HttpOnly',
              'second=2; Path=/v1/auth',
            ],
          });
          res.end();
        } else if (req.url === '/v1/gzip') {
          const body = gzipSync('{"compressed":true}');
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': body.length,
          });
          res.end(body);
        } else if (req.url === '/v1/events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(': connected\n\n');
          // Left open: the client reads the first frame, then cancels.
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('delivers a streamed POST body with its length and the rewritten headers', async () => {
    const response = await proxyApiRequest(
      new Request(`${APP}/v1/cart/merge?locale=vi`, {
        method: 'POST',
        body: JSON.stringify({ items: [{ variantId: 'v', quantity: 2 }] }),
        headers: {
          'content-type': 'application/json',
          // As on a request received from a browser.
          'content-length': '42',
          'x-forwarded-for': '6.6.6.6',
        },
      }),
      { apiOrigin: api, clientIp: '203.0.113.9', proxySecret: SECRET },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
    const upstream = seen.at(-1);
    expect(upstream).toMatchObject({
      method: 'POST',
      url: '/v1/cart/merge?locale=vi',
      body: '{"items":[{"variantId":"v","quantity":2}]}',
    });
    expect(upstream?.headers).toMatchObject({
      host: new URL(api).host,
      'content-type': 'application/json',
      'content-length': '42',
      'x-forwarded-for': '203.0.113.9',
      'x-forwarded-host': 'shop.example.com',
      [API_PROXY_SECRET_HEADER]: SECRET,
    });
  });

  it('does not follow redirects and keeps each Set-Cookie separate', async () => {
    const response = await proxyApiRequest(new Request(`${APP}/v1/auth/google?app=web`), {
      apiOrigin: api,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth?state=web.abc',
    );
    expect(response.headers.getSetCookie()).toEqual([
      'oauth_state_web=web.abc; Path=/v1/auth; Expires=Thu, 26 Nov 2026 10:00:00 GMT; HttpOnly',
      'second=2; Path=/v1/auth',
    ]);
  });

  it('returns a readable body for a compressed API reply', async () => {
    const response = await proxyApiRequest(new Request(`${APP}/v1/gzip`), { apiOrigin: api });
    expect(response.headers.has('content-encoding')).toBe(false);
    expect(response.headers.has('content-length')).toBe(false);
    await expect(response.json()).resolves.toEqual({ compressed: true });
  });

  it('yields an SSE frame while the API keeps the stream open, and aborts with the client', async () => {
    const client = new AbortController();
    const response = await proxyApiRequest(
      new Request(`${APP}/v1/events`, { signal: client.signal }),
      { apiOrigin: api },
    );
    const reader = response.body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe(': connected\n\n');

    client.abort();
    await expect(reader?.read()).rejects.toThrow();
  });
});
