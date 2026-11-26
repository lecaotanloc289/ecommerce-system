/** Local API origin used when no env var is set outside production (`pnpm dev`). */
const DEV_API_ORIGIN = 'http://localhost:3001';

/**
 * API origin WITHOUT the `/v1` prefix (the generated SDK paths already start with `/v1`).
 * A trailing slash or `/v1` in the env value is tolerated and stripped.
 */
export function normalizeApiOrigin(value: string): string {
  return value.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

function resolve(value: string | undefined, name: string): string {
  if (value && value.trim()) return normalizeApiOrigin(value);
  if (process.env.NODE_ENV !== 'production') return DEV_API_ORIGIN;
  throw new Error(`${name} is not set — the storefront cannot reach the API`);
}

/**
 * Browser-side API base. Unset (the default, and every deployed build): `''` — the browser calls
 * `/v1/...` on the storefront's own origin and `app/v1/[...path]/route.ts` forwards it to the
 * API, so the refresh and OAuth state cookies are first-party. Set (`NEXT_PUBLIC_API_URL`, e.g.
 * the e2e stack): that origin is called directly. `value` defaults to the literal
 * `process.env.NEXT_PUBLIC_API_URL`, which Next inlines at build time.
 */
export function browserApiOrigin(
  value: string | undefined = process.env.NEXT_PUBLIC_API_URL,
): string {
  return value?.trim() ? normalizeApiOrigin(value) : '';
}

/**
 * Server-side (RSC / the `/v1` route handler) API origin: `API_URL`, else the public
 * `NEXT_PUBLIC_API_URL`. Read at request time (Workers: a `vars` entry in `wrangler.jsonc`).
 */
export function serverApiOrigin(): string {
  // `||`: an empty API_URL (set but blank) falls back too.
  return resolve(process.env.API_URL || process.env.NEXT_PUBLIC_API_URL, 'API_URL');
}

/** Local admin app origin (`pnpm --filter @apps/admin dev`), used when unset outside production. */
const DEV_ADMIN_ORIGIN = 'http://localhost:5173';

/**
 * Seller portal entry (`<admin origin>/vendor`) for an approved vendor, or null when the admin
 * origin isn't configured in production (the link is then hidden). `value` defaults to the
 * literal `process.env.NEXT_PUBLIC_ADMIN_URL`, which Next inlines at build time.
 */
export function vendorPortalUrl(
  value: string | undefined = process.env.NEXT_PUBLIC_ADMIN_URL,
): string | null {
  const configured = value?.trim().replace(/\/+$/, '');
  if (configured) return `${configured}/vendor`;
  return process.env.NODE_ENV !== 'production' ? `${DEV_ADMIN_ORIGIN}/vendor` : null;
}
