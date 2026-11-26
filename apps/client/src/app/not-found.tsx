'use client';

import { usePathname } from 'next/navigation';
import { hasLocale } from 'next-intl';
import { NotFoundContent } from '@/components/common/not-found-content';
import { StorefrontShell } from '@/components/layout/storefront-shell';
import { routing } from '@/i18n/routing';

/**
 * 404 outside `[locale]/layout.tsx`: that layout calls `notFound()` for a first segment that
 * is not a locale (a path the middleware skips, e.g. `/missing.png`), so this file re-creates
 * the storefront shell. A 404 under a valid locale renders `[locale]/not-found.tsx` instead.
 *
 * Client component on purpose: Next evaluates the root not-found as part of EVERY route's
 * tree. As a server component it read the request (next-intl `getLocale()` and the server
 * `NextIntlClientProvider` both fall back to `headers()` outside the locale layout), which
 * made every page dynamic and left `prerender-manifest.json` empty. The locale is the path's
 * first segment — what the middleware would report — else the default.
 */
export default function GlobalNotFound() {
  const segment = usePathname().split('/')[1];
  const locale = hasLocale(routing.locales, segment) ? segment : routing.defaultLocale;
  return (
    <StorefrontShell locale={locale}>
      <NotFoundContent />
    </StorefrontShell>
  );
}
