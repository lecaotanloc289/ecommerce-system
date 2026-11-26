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
 * Same-origin API proxy: `/v1/*` on the storefront origin → the API (`API_URL`). The browser
 * only talks to the storefront, so the refresh and OAuth state cookies are first-party. Bodies
 * are streamed both ways (SSE included). `CF-Connecting-IP` is written by Cloudflare's edge on
 * the Workers deployment; `API_PROXY_SECRET` (a Worker secret, set only there) lets the API trust
 * it as the client IP. Server components do not come through here — they call `API_URL` directly.
 */
function forward(request: Request): Promise<Response> {
  return proxyApiRequest(request, {
    apiOrigin: apiOrigin(),
    clientIp: request.headers.get('cf-connecting-ip'),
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
