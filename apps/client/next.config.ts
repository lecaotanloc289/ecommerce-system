import type { NextConfig } from 'next';
import createNextIntlPlugin from 'next-intl/plugin';
import { initOpenNextCloudflareForDev } from '@opennextjs/cloudflare';

// SSR on Cloudflare Workers via @opennextjs/cloudflare (`pnpm preview` / `pnpm deploy`).
// Locale routing (`/vi`, `/en`) comes from next-intl — see src/i18n/routing.ts + src/middleware.ts.
const withNextIntl = createNextIntlPlugin('./src/i18n/request.ts');

const config: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@repo/ui'],
  // `@repo/ui` is a barrel of `'use client'` modules: without this, one `import { Toaster }`
  // from a server component makes every component in it (Select, Tooltip, Dialog, …) a client
  // reference of that layout, so all of them ship on every page. Rewrites to direct imports.
  experimental: { optimizePackageImports: ['@repo/ui'] },
  headers() {
    return Promise.resolve([
      // Every response: no framing by another site (clickjacking of checkout / account actions),
      // no MIME sniffing, no full URL in cross-origin Referers, HTTPS only once seen over HTTPS.
      // No script-src: Next's inline RSC payload scripts and the theme no-flash script would need
      // per-request nonces, i.e. no prerendered pages.
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
        ],
      },
      // The CRM unsubscribe page's URL carries a secret token: browsers must not send it as a
      // Referer (fonts, avatars, any link followed from the page). The page metadata sets the
      // same policy as a <meta> tag. Listed after the global entry: for the same header key the
      // last matching entry wins.
      {
        source: '/:locale(vi|en)/unsubscribe',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
    ]);
  },
};

export default withNextIntl(config);

// Exposes Cloudflare bindings (getCloudflareContext) to `next dev`.
void initOpenNextCloudflareForDev();
