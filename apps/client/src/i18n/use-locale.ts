'use client';

import { useMemo } from 'react';
import { useLocale as useRouteLocale } from 'next-intl';
import { createWebTranslator, type AppLocale, type WebTFunction } from '@repo/i18n';

// Client glue only — the locale comes from the URL segment (`/vi`, `/en`) via next-intl;
// catalogs, key typing and the translator live in @repo/i18n.
export type { WebMessageKey, WebTFunction } from '@repo/i18n';

/** Current route locale + its translator. Switch locale with `LocaleToggle` (URL change). */
export function useLocale(): { locale: AppLocale; t: WebTFunction } {
  const locale = useRouteLocale();
  const t = useMemo(() => createWebTranslator(locale), [locale]);
  return { locale, t };
}

/** Convenience: just the translate function. */
export function useT(): WebTFunction {
  return useLocale().t;
}
