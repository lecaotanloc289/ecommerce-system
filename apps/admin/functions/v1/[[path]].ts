import { proxyApiRequest } from '@repo/sdk/proxy';

/** Bindings of the Pages project (`wrangler.jsonc` vars + the `API_PROXY_SECRET` secret). */
interface Env {
  API_ORIGIN?: string;
  API_PROXY_SECRET?: string;
}

/** The part of the Pages Functions event context this function reads. */
interface Context {
  request: Request;
  env: Env;
}

/**
 * Cloudflare Pages Function for `/v1/*` (all methods): forwards the request to the API so the
 * browser only ever talks to the admin origin — the refresh and OAuth state cookies are then
 * first-party. Pages serves everything else (the SPA) without invoking a function.
 * `CF-Connecting-IP` is written by Cloudflare's edge, so it is the real client address here.
 */
export function onRequest({ request, env }: Context): Promise<Response> {
  return proxyApiRequest(request, {
    apiOrigin: env.API_ORIGIN,
    clientIp: request.headers.get('cf-connecting-ip'),
    proxySecret: env.API_PROXY_SECRET,
  });
}
