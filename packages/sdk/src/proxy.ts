// Same-origin `/v1` proxy for the frontends' edge runtimes (storefront Worker route handler, admin
// Pages Function). Web-standard `fetch` / `Request` / `Response` only: runs on workerd and Node.
// Kept out of `index.ts` so an edge bundle that imports it does not pull in the API client.

/**
 * Header in which the proxy presents `API_PROXY_SECRET` to the API, which then trusts the
 * `X-Forwarded-For` entry the proxy wrote. Same literal as `server/src/common/api-proxy.ts`.
 */
export const API_PROXY_SECRET_HEADER = 'x-api-proxy-secret';

/**
 * The trusted-SSR headers (decision H4): only the storefront's server runtime may send them, never a
 * browser through this proxy. Same literals as `SSR_CLIENT_KEY_HEADER` / `SSR_CLIENT_IP_HEADER` in
 * `server/src/common/rate-limit.ts` and `apps/client/src/lib/api/ssr-client.ts` — change all three together.
 */
const SSR_CLIENT_HEADERS = ['x-ssr-client-key', 'x-ssr-client-ip'];

export interface ApiProxyOptions {
  /**
   * API origin, from the deployment's own server-side configuration — never from the request.
   * Any path on it is ignored. Missing or not http(s) → the proxy answers 500.
   */
  apiOrigin: string | undefined;
  /**
   * The end user's IP as established by the platform the proxy runs on (Cloudflare:
   * `CF-Connecting-IP`, which the edge overwrites). Only pass a value the client cannot forge.
   */
  clientIp?: string | null | undefined;
  /** `API_PROXY_SECRET` shared with the API; sent only together with `clientIp`. */
  proxySecret?: string | undefined;
  /** Injected in tests; defaults to global `fetch`. */
  fetch?: typeof fetch;
}

const API_PREFIX = '/v1';

/** Connection-level headers (RFC 9110 §7.6.1): they describe one hop and are never forwarded. */
const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
];

/**
 * Request headers that are not forwarded: the runtime sets `host` and negotiates
 * `accept-encoding` itself (it must be able to decode the reply), `expect` is unsupported by
 * `fetch`, and everything that claims a client address or the proxy's identity is client-supplied
 * here — the proxy writes its own (see `forwardHeaders`). All `x-forwarded-*` and `cf-*` go too.
 */
const DROPPED_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP,
  'host',
  'accept-encoding',
  'expect',
  'forwarded',
  'x-real-ip',
  'true-client-ip',
  'fly-client-ip',
  API_PROXY_SECRET_HEADER,
  ...SSR_CLIENT_HEADERS,
]);

/** Statuses whose response must not carry a body (`new Response` throws otherwise). */
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

/** One address, nothing else — a value with a comma would add forged X-Forwarded-For entries. */
const IP_ADDRESS = /^[0-9a-fA-F:.]{2,45}$/;

function errorResponse(status: number, errorCode: string): Response {
  return new Response(JSON.stringify({ errorCode, params: {} }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** Headers named by `Connection` are hop-by-hop too. */
function connectionTokens(headers: Headers): string[] {
  return (headers.get('connection') ?? '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean);
}

function forwardHeaders(request: Request, url: URL, options: ApiProxyOptions): Headers {
  const headers = new Headers(request.headers);
  const dropped = new Set([...DROPPED_REQUEST_HEADERS, ...connectionTokens(headers)]);
  for (const name of [...headers.keys()]) {
    if (dropped.has(name) || name.startsWith('x-forwarded-') || name.startsWith('cf-')) {
      headers.delete(name);
    }
  }

  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
  const clientIp = options.clientIp?.trim();
  if (clientIp && IP_ADDRESS.test(clientIp)) {
    // Exactly one entry, written here: whatever the client sent as X-Forwarded-For is gone.
    headers.set('x-forwarded-for', clientIp);
    if (options.proxySecret) headers.set(API_PROXY_SECRET_HEADER, options.proxySecret);
  }
  return headers;
}

function responseHeaders(upstream: Response): Headers {
  const headers = new Headers(upstream.headers);
  for (const name of [...HOP_BY_HOP, ...connectionTokens(headers)]) headers.delete(name);
  // `fetch` hands over a decoded body; the encoded length and coding no longer describe it.
  if (headers.has('content-encoding')) {
    headers.delete('content-encoding');
    headers.delete('content-length');
  }
  // One header line per cookie, on every runtime (a combined value would corrupt `Expires=…,`).
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length > 0) {
    headers.delete('set-cookie');
    for (const cookie of cookies) headers.append('set-cookie', cookie);
  }
  return headers;
}

function parseOrigin(value: string | undefined): URL | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Forwards one `/v1/*` request to the API and returns its response as is.
 *
 * - **Not an open proxy:** only `/v1` paths, only to `options.apiOrigin`; path and query are
 *   copied verbatim onto that origin, and the result is checked to still be on it.
 * - **Request:** method, headers and body pass through; the body is streamed, not buffered.
 *   Client-supplied forwarding headers are dropped; the proxy sets `X-Forwarded-Host` / `-Proto`
 *   from the request URL and, when it knows the client IP, a single-entry `X-Forwarded-For`
 *   plus the proxy secret that lets the API trust it.
 * - **Response:** status, headers (every `Set-Cookie`, `Location` untouched — redirects are not
 *   followed) and body pass through as a stream, so SSE works.
 * - **Failures of the proxy itself** use the API's error shape `{ errorCode, params }`:
 *   404 outside `/v1`, 500 when misconfigured, 502 when the API is unreachable.
 */
export async function proxyApiRequest(
  request: Request,
  options: ApiProxyOptions,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== API_PREFIX && !url.pathname.startsWith(`${API_PREFIX}/`)) {
    return errorResponse(404, 'common.error.not-found');
  }

  const origin = parseOrigin(options.apiOrigin);
  // An origin pointing back at this app would forward to itself forever.
  if (!origin || origin.origin === url.origin) return errorResponse(500, 'common.error.internal');
  const target = new URL(`${origin.origin}${url.pathname}${url.search}`);
  if (target.origin !== origin.origin) return errorResponse(500, 'common.error.internal');

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers: forwardHeaders(request, url, options),
    redirect: 'manual',
    signal: request.signal,
  };
  if (request.body) {
    init.body = request.body;
    init.duplex = 'half'; // required by Node to send a streamed body
  }

  let upstream: Response;
  try {
    upstream = await (options.fetch ?? fetch)(target, init);
  } catch {
    return errorResponse(502, 'common.error.internal');
  }
  // A browser-style opaque redirect (status 0) cannot be relayed.
  if (upstream.status < 200 || upstream.status > 599) {
    return errorResponse(502, 'common.error.internal');
  }

  return new Response(NULL_BODY_STATUSES.has(upstream.status) ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders(upstream),
  });
}
