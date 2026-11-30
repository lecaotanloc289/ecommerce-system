'use client';

import * as React from 'react';
import { CheckCircle2, CircleAlert } from 'lucide-react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  RadioGroup,
  RadioGroupItem,
} from '@repo/ui';
import { useLocale } from '@/i18n/use-locale';
import { useClientHydration } from '@/lib/use-client-hydration';
import { unsubscribe } from '@/lib/api/crm';
import { describeError } from '@/lib/api/error-message';
import {
  createUnsubscribeMemory,
  unsubscribeFailure,
  unsubscribeScopeChoices,
  type UnsubscribeLink,
  type UnsubscribeScope,
} from '@/lib/unsubscribe';
import { ButtonLink } from '../common/button-link';

/** This tab's memory of the page (module singleton, memory only — see `UnsubscribeMemory`). */
const memory = createUnsubscribeMemory();

/** Read token + scope once, then drop the token from the URL (see `hrefWithoutToken`). */
function takeFromLocation() {
  return memory.take(window.location.href, (href) => window.history.replaceState(null, '', href));
}

/** The page's first phase once mounted, from the link (or what this tab remembers). */
function readPhase(): Phase {
  const known = takeFromLocation();
  if (!known) return { kind: 'invalid' };
  if (known.kind === 'done') return { kind: 'done', scope: known.scope };
  return { kind: 'ready', link: known.link, error: null };
}

type Phase =
  | { kind: 'reading' }
  | { kind: 'invalid' }
  | { kind: 'ready'; link: UnsubscribeLink; error: string | null }
  | { kind: 'submitting'; link: UnsubscribeLink }
  | { kind: 'done'; scope: UnsubscribeScope };

const SCOPE_LABEL = {
  MARKETING: 'customerCrm.unsubscribe.scopeMarketing',
  ALL: 'customerCrm.unsubscribe.scopeAll',
} as const;

/**
 * Public `/{locale}/unsubscribe?token=&scope=` (CRM email footer). Nothing happens on load —
 * mail scanners prefetch links — the visitor confirms with the button, which sends
 * `POST /v1/crm/unsubscribe {token, scope}`. A MARKETING link lets them choose marketing-only or
 * everything; an ALL link only everything.
 */
export function UnsubscribePanel() {
  const { locale, t } = useLocale();
  const [phase, setPhase] = React.useState<Phase>({ kind: 'reading' });
  useClientHydration(setPhase, readPhase);
  // The visitor's choice; until they pick one, the link's own scope.
  const [chosenScope, setScope] = React.useState<UnsubscribeScope | null>(null);
  const scope =
    chosenScope ??
    (phase.kind === 'ready' || phase.kind === 'submitting' ? phase.link.scope : 'MARKETING');

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (phase.kind !== 'ready') return;
    const { link } = phase;
    setPhase({ kind: 'submitting', link });
    try {
      await unsubscribe({ token: link.token, scope });
      memory.done(scope);
      setPhase({ kind: 'done', scope });
    } catch (error) {
      if (unsubscribeFailure(error) === 'invalid') {
        memory.forget();
        setPhase({ kind: 'invalid' });
      } else {
        setPhase({ kind: 'ready', link, error: describeError(locale, error) });
      }
    }
  };

  const links = (
    <div className="flex flex-wrap gap-3">
      <ButtonLink href="/account/preferences" variant="secondary">
        {t('customerCrm.unsubscribe.managePreferences')}
      </ButtonLink>
      <ButtonLink href="/" variant="ghost">
        {t('customerCrm.unsubscribe.backHome')}
      </ButtonLink>
    </div>
  );

  let content: React.ReactNode;
  if (phase.kind === 'reading') {
    content = (
      <p role="status" className="text-body-m text-text-muted">
        {t('common.loading')}
      </p>
    );
  } else if (phase.kind === 'invalid') {
    content = (
      <>
        <Alert variant="danger">
          <CircleAlert aria-hidden />
          <AlertTitle>{t('customerCrm.unsubscribe.invalid')}</AlertTitle>
          <AlertDescription>{t('customerCrm.unsubscribe.invalidHint')}</AlertDescription>
        </Alert>
        {links}
      </>
    );
  } else if (phase.kind === 'done') {
    content = (
      <>
        <Alert variant="success" role="status">
          <CheckCircle2 aria-hidden />
          <AlertTitle>
            {phase.scope === 'ALL'
              ? t('customerCrm.unsubscribe.doneAll')
              : t('customerCrm.unsubscribe.doneMarketing')}
          </AlertTitle>
        </Alert>
        {links}
      </>
    );
  } else {
    const choices = unsubscribeScopeChoices(phase.link.scope);
    const submitting = phase.kind === 'submitting';
    content = (
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-5">
        <p className="text-body-m text-text-body">
          {choices.length > 1
            ? t('customerCrm.unsubscribe.intro')
            : t('customerCrm.unsubscribe.introAll')}
        </p>
        {choices.length > 1 ? (
          <div className="flex flex-col gap-2">
            <p id="unsubscribe-scope" className="text-body-m font-medium text-text-primary">
              {t('customerCrm.unsubscribe.scopeLabel')}
            </p>
            <RadioGroup
              aria-labelledby="unsubscribe-scope"
              value={scope}
              disabled={submitting}
              onValueChange={(value) => setScope(value === 'ALL' ? 'ALL' : 'MARKETING')}
            >
              {choices.map((choice) => (
                <div key={choice} className="flex items-center gap-2">
                  <RadioGroupItem value={choice} id={`unsubscribe-scope-${choice}`} />
                  <label
                    htmlFor={`unsubscribe-scope-${choice}`}
                    className="text-body-m text-text-body"
                  >
                    {t(SCOPE_LABEL[choice])}
                  </label>
                </div>
              ))}
            </RadioGroup>
          </div>
        ) : null}
        {phase.kind === 'ready' && phase.error ? (
          <p role="alert" className="text-body-m text-danger-fg">
            {phase.error}
          </p>
        ) : null}
        <div>
          <Button type="submit" variant="destructive" loading={submitting}>
            {t('customerCrm.unsubscribe.confirm')}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <Card className="mx-auto flex w-full max-w-lg flex-col gap-5 p-6 lg:p-8">
      <h1 className="font-heading text-h4 font-bold tracking-tight text-text-primary">
        {t('customerCrm.unsubscribe.title')}
      </h1>
      {content}
    </Card>
  );
}
