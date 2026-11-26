/**
 * Trusted-client headers for server-side API reads (decision H4). The storefront renders on a
 * Worker, so every visitor's SSR calls reach the API from the Worker's egress IP and would share
 * one rate-limit bucket. With the shared secret `SSR_CLIENT_KEY` the API accepts the visitor's IP
 * from us and counts the call in that visitor's bucket (`server/CLAUDE.md` "Rate limit").
 *
 * Header names must match `server/src/common/rate-limit.ts`.
 */
export const SSR_CLIENT_KEY_HEADER = 'x-ssr-client-key';
export const SSR_CLIENT_IP_HEADER = 'x-ssr-client-ip';

/**
 * Request header holding the visitor's IP. Cloudflare sets it at the edge on every request to the
 * Worker and overwrites anything the visitor sent, so it cannot be forged there. Without
 * Cloudflare in front (`next start`, `next dev`) it is visitor-controlled — do not set
 * `SSR_CLIENT_KEY` on such a deployment.
 */
export const VISITOR_IP_HEADER = 'cf-connecting-ip';

/**
 * Visible ASCII, no whitespace. `Headers.set()` throws on a value it cannot encode (a newline, a
 * character outside Latin-1), which would fail every server-side read — so anything else is never
 * put in a header. The API's env schema demands the same of its `SSR_CLIENT_KEY`.
 */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

/**
 * Headers to add to an SSR API call: the key plus the visitor's IP, or nothing when either is
 * missing or not header-safe (the API then limits by the connecting IP, as before). The key is
 * never sent alone.
 */
export function ssrClientHeaders(
  key: string | undefined,
  visitorIp: string | null | undefined,
): Record<string, string> {
  const secret = key?.trim();
  const ip = visitorIp?.trim();
  if (!secret || !ip || !HEADER_SAFE.test(secret) || !HEADER_SAFE.test(ip)) return {};
  return { [SSR_CLIENT_KEY_HEADER]: secret, [SSR_CLIENT_IP_HEADER]: ip };
}
