// Build-time config. Anything `VITE_*` is inlined into the public bundle — never put secrets here.

const DEFAULT_API_URL = 'http://localhost:3001';

/**
 * API base for `@repo/sdk` (generated paths already start with `/v1`). A trailing `/v1` or `/`
 * is stripped so `VITE_API_URL=http://localhost:3001/v1` does not produce `/v1/v1/...`.
 *
 * Unset: a production build uses `''` — the browser calls `/v1/...` on the admin's own origin,
 * which the Pages Function `functions/v1/[[path]].ts` forwards to the API (cookies stay
 * first-party); the dev server uses the local API.
 */
export function normalizeApiUrl(raw: string | undefined, isProductionBuild = false): string {
  const value = raw?.trim();
  if (!value) return isProductionBuild ? '' : DEFAULT_API_URL;
  return value.replace(/\/+$/, '').replace(/\/v1$/, '');
}

export const env = {
  apiUrl: normalizeApiUrl(import.meta.env.VITE_API_URL, import.meta.env.PROD),
} as const;
