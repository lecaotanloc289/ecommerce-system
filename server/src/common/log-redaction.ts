/** Query parameters whose values are credentials and must never reach the request log. */
const SECRET_QUERY_PARAMS = ['token', 'code', 'state'];

/**
 * Request headers the request log keeps; every other header is dropped. An allow-list, so a new
 * credential header (webhook secrets such as Cloudflare's `cf-webhook-auth`, proxy / SSR keys,
 * cookies, bearer tokens) is never logged by default. No `referer`: it can carry another page's
 * query-string token.
 */
export const LOGGED_REQUEST_HEADERS: readonly string[] = [
  'host',
  'user-agent',
  'content-type',
  'content-length',
  'accept',
  'origin',
  'x-forwarded-for',
  'x-request-id',
  'cf-ray',
];

/**
 * Replaces the values of secret query parameters (`?token=…`, e.g. the RFC 8058 one-click
 * unsubscribe link `POST /v1/crm/unsubscribe/one-click?token=…` — a permanent per-(customer, shop)
 * credential) and the OAuth callback's `?code=` / `?state=` (`GET /v1/auth/<provider>/callback`: a code
 * left unredeemed by a failed callback could be injected into another login) with `[redacted]`.
 * Anything that does not parse is returned unchanged.
 */
export function redactUrlSecrets(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const params = new URLSearchParams(url.slice(q + 1));
  let changed = false;
  for (const name of SECRET_QUERY_PARAMS) {
    if (params.has(name)) {
      params.set(name, '[redacted]');
      changed = true;
    }
  }
  return changed ? `${url.slice(0, q)}?${params.toString()}` : url;
}

/** The standard pino request serialization (pino-std-serializers) this serializer receives. */
export interface SerializedRequest {
  id?: unknown;
  method?: unknown;
  url?: unknown;
  query?: unknown;
  params?: unknown;
  headers?: unknown;
  remoteAddress?: unknown;
  remotePort?: unknown;
}

export interface LoggedRequest {
  id?: unknown;
  method?: unknown;
  url?: unknown;
  headers: Record<string, unknown>;
  remoteAddress?: unknown;
  remotePort?: unknown;
}

/**
 * pino-http `serializers.req` (pino-http wraps it around the standard serializer): keeps id,
 * method, the url with secret query values redacted, the allow-listed headers and the peer address.
 * `query` and `params` are dropped — the url already carries both (redacted), while `query` is the
 * parsed copy the Nest Fastify adapter puts on the raw request, with the token in clear.
 */
export function serializeRequest(req: SerializedRequest): LoggedRequest {
  const headers: Record<string, unknown> = {};
  if (req.headers && typeof req.headers === 'object') {
    const source = req.headers as Record<string, unknown>;
    for (const name of LOGGED_REQUEST_HEADERS) {
      if (source[name] !== undefined) headers[name] = source[name];
    }
  }
  return {
    id: req.id,
    method: req.method,
    url: typeof req.url === 'string' ? redactUrlSecrets(req.url) : req.url,
    headers,
    remoteAddress: req.remoteAddress,
    remotePort: req.remotePort,
  };
}
