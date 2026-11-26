import { proxyApiRequest } from '@repo/sdk/proxy';
import { serverApiOrigin } from '@/lib/api/config';

// Every call goes to the API: nothing here is prerendered or cached.
export const dynamic = 'force-dynamic';

function apiOrigin(): string | undefined {
  try {
    return serverApiOrigin();
  } catch {
    return undefined; // not configured → the proxy answers 500
  }
}

/**
 * The end user's IP, only where the platform establishes it: on Workers (workerd names itself in
 * `navigator.userAgent`) Cloudflare's edge overwrites `CF-Connecting-IP`. On any other runtime
 * (`next dev`, `next start`) that header is whatever the client sent, so it is ignored there.
 */
function edgeClientIp(request: Request): string | null {
  const onWorkers =
    typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
  return onWorkers ? request.headers.get('cf-connecting-ip') : null;
}

/**
 * Same-origin API proxy: `/v1/*` on the storefront origin → the API (`API_URL`). The browser
 * only talks to the storefront, so the refresh and OAuth state cookies are first-party. Bodies
 * are streamed both ways (SSE included). On the Workers deployment the client IP is forwarded
 * and `API_PROXY_SECRET` (a Worker secret) lets the API trust it; elsewhere neither is sent.
 * Server components do not come through here — they call `API_URL` directly.
 */
function forward(request: Request): Promise<Response> {
  return proxyApiRequest(request, {
    apiOrigin: apiOrigin(),
    clientIp: edgeClientIp(request),
    proxySecret: process.env.API_PROXY_SECRET,
  });
}

export {
  forward as GET,
  forward as HEAD,
  forward as POST,
  forward as PUT,
  forward as PATCH,
  forward as DELETE,
  forward as OPTIONS,
};
