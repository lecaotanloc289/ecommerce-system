'use client';

import * as React from 'react';
import { TERMS_VERSION } from '@repo/core';
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@repo/ui';
import { Link, usePathname } from '@/i18n/navigation';
import { useLocale } from '@/i18n/use-locale';
import { acceptTerms } from '@/lib/api/account';
import { describeError } from '@/lib/api/error-message';
import { newIdempotencyKey } from '@/lib/idempotency';
import { LEGAL_PAGES } from '@/lib/legal';
import { isLegalPath, needsTermsAcceptance } from '@/lib/terms';
import { useAuth } from '@/store/auth-provider';

/**
 * Asks a signed-in customer to accept the current terms (decision G7) when they never did or
 * accepted an older `TERMS_VERSION`. "Not now" hides it until the next page load; checkout asks
 * again (the API refuses an order without it). Hidden on the legal pages so they can be read.
 */
export function TermsPrompt() {
  const { locale, t } = useLocale();
  const { status, user, refreshUser } = useAuth();
  const pathname = usePathname();
  const [dismissed, setDismissed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const keyRef = React.useRef<string | null>(null);

  const open =
    status === 'authenticated' &&
    needsTermsAcceptance(user) &&
    !dismissed &&
    !isLegalPath(pathname);

  const accept = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    keyRef.current ??= newIdempotencyKey();
    try {
      await acceptTerms(TERMS_VERSION, keyRef.current);
      keyRef.current = null;
      await refreshUser();
    } catch (e) {
      setError(describeError(locale, e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => setDismissed(!next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('terms.promptTitle')}</DialogTitle>
          <DialogDescription>{t('terms.promptBody')}</DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-1 text-body-m">
          <li>
            <Link href={LEGAL_PAGES.terms} className="text-brand-text underline">
              {t('legal.nav.terms')}
            </Link>
          </li>
          <li>
            <Link href={LEGAL_PAGES.privacy} className="text-brand-text underline">
              {t('legal.nav.privacy')}
            </Link>
          </li>
        </ul>
        {error ? (
          <Alert variant="danger">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter>
          <Button variant="secondary" onClick={() => setDismissed(true)}>
            {t('terms.later')}
          </Button>
          <Button loading={busy} onClick={() => void accept()}>
            {busy ? t('terms.accepting') : t('terms.accept')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
