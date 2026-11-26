import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Env } from '../config/env';

/** Header in which the same-origin `/v1` proxies present `API_PROXY_SECRET`. */
export const API_PROXY_SECRET_HEADER = 'x-api-proxy-secret';

const sha256 = (value: string): Buffer => createHash('sha256').update(value).digest();

/**
 * Proxy hops to skip in X-Forwarded-For for this request (the `clientIp()` argument).
 *
 * `TRUSTED_PROXY_HOPS` counts the proxies every request passes (the Fly edge). The frontends'
 * same-origin `/v1` proxies add one more hop, but not every request comes through them — the API
 * host is reachable directly, where the same X-Forwarded-For position is client-supplied. So the
 * extra hop counts only when the request proves it came from a proxy of ours by carrying
 * `API_PROXY_SECRET` (compared in constant time). Without the secret, or with it unset, the
 * entry written by the infrastructure proxies is used and a forged X-Forwarded-For changes nothing.
 */
export function trustedProxyHops(
  request: Pick<FastifyRequest, 'headers'>,
  env: Pick<Env, 'TRUSTED_PROXY_HOPS' | 'API_PROXY_SECRET'>,
): number {
  const presented = request.headers[API_PROXY_SECRET_HEADER];
  const viaProxy =
    env.API_PROXY_SECRET !== undefined &&
    typeof presented === 'string' &&
    timingSafeEqual(sha256(presented), sha256(env.API_PROXY_SECRET));
  return env.TRUSTED_PROXY_HOPS + (viaProxy ? 1 : 0);
}
