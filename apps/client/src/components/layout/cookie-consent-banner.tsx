'use client';

import * as React from 'react';
import { Button } from '@repo/ui';
import { Link } from '@/i18n/navigation';
import { useT } from '@/i18n/use-locale';
import {
  cookieConsentAssignment,
  readCookieConsent,
  type CookieConsent,
} from '@/lib/cookie-consent';
import { LEGAL_PAGES } from '@/lib/legal';

const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const readChoice = () => readCookieConsent(document.cookie);
// Server render / prerender: behave as if a choice existed, so the HTML never holds the banner.
const serverChoice = (): CookieConsent => 'essential';

/**
 * Cookie banner (decision G8). Shown in the browser only while no choice is stored, so the
 * prerendered HTML never contains it (no flash for returning visitors). The choice is kept in the
 * first-party `cookie_consent` cookie (`lib/cookie-consent.ts`).
 */
export function CookieConsentBanner() {
  const t = useT();
  const stored = React.useSyncExternalStore(subscribe, readChoice, serverChoice);
  if (stored !== null) return null;

  const choose = (choice: CookieConsent) => {
    // The cookie store API is not in every supported browser yet; this is the portable setter.
    document.cookie = cookieConsentAssignment(choice, window.location.protocol === 'https:');
    for (const listener of listeners) listener();
  };

  return (
    <section
      aria-label={t('cookieConsent.label')}
      className="fixed inset-x-3 bottom-3 z-40 mx-auto max-w-3xl rounded-lg border border-border-default bg-bg-elevated p-4 shadow-lg sm:inset-x-6"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-body-s text-text-body">
          {t('cookieConsent.message')}{' '}
          <Link href={LEGAL_PAGES.cookies} className="text-brand-text underline">
            {t('cookieConsent.learnMore')}
          </Link>
        </p>
        <div className="flex shrink-0 gap-2">
          <Button size="sm" variant="secondary" onClick={() => choose('essential')}>
            {t('cookieConsent.essentialOnly')}
          </Button>
          <Button size="sm" onClick={() => choose('all')}>
            {t('cookieConsent.acceptAll')}
          </Button>
        </div>
      </div>
    </section>
  );
}
