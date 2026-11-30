/** Query parameters whose values are credentials and must never reach the request log. */
const SECRET_QUERY_PARAMS = ['token', 'code', 'state'];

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

/**
 * A copy of a parsed query object with the secret values replaced; any other value is returned as
 * is. Never mutates its argument: it is the live `request.query` the handler reads.
 */
function redactQuerySecrets(query: unknown): unknown {
  if (typeof query !== 'object' || query === null) return query;
  if (!SECRET_QUERY_PARAMS.some((name) => Object.hasOwn(query, name))) return query;
  const copy: Record<string, unknown> = { ...query };
  for (const name of SECRET_QUERY_PARAMS) {
    if (Object.hasOwn(copy, name)) copy[name] = '[redacted]';
  }
  return copy;
}

/**
 * pino-http `serializers.req`: the standard serialized request with secret query values redacted —
 * in `url` and in `query`, which the standard serializer also logs (Nest's Fastify middleware layer
 * copies the parsed query onto the raw request). `query` is replaced by a copy, never edited in
 * place: pino serializes the request binding when the request starts, before the handler runs.
 */
export function redactRequestUrl<T extends { url?: unknown; query?: unknown }>(req: T): T {
  if (typeof req.url === 'string') req.url = redactUrlSecrets(req.url);
  if (req.query !== undefined) req.query = redactQuerySecrets(req.query);
  return req;
}
