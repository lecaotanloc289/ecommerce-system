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
import { unsubscribe } from '@/lib/api/crm';
import { describeError } from '@/lib/api/error-message';
import {
  hrefWithoutToken,
  parseUnsubscribeLink,
  unsubscribeFailure,
  unsubscribeScopeChoices,
  type UnsubscribeLink,
  type UnsubscribeScope,
} from '@/lib/unsubscribe';
import { ButtonLink } from '../common/button-link';

/**
 * What this tab knows about the page, in memory only (never in storage): the token is removed
 * from the address bar on arrival, so switching the language — a client navigation to the same
 * page without it — finds the link (or the finished outcome) here. A reload forgets it. Once the
 * unsubscribe went through, only the scope is kept, not the token.
 */
type Remembered =
  | { kind: 'link'; link: UnsubscribeLink }
  | { kind: 'done'; scope: UnsubscribeScope };
let remembered: Remembered | null = null;

/** Read token + scope once, then drop the token from the URL (see `hrefWithoutToken`). */
function takeFromLocation(): Remembered | null {
  const search = new URLSearchParams(window.location.search);
  if (!search.has('token')) return remembered;
  const link = parseUnsubscribeLink(search);
  window.history.replaceState(null, '', hrefWithoutToken(window.location.href));
  remembered = link ? { kind: 'link', link } : null;
  return remembered;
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
  const [scope, setScope] = React.useState<UnsubscribeScope>('MARKETING');

  React.useEffect(() => {
    const known = takeFromLocation();
    if (!known) {
      setPhase({ kind: 'invalid' });
    } else if (known.kind === 'done') {
      setPhase({ kind: 'done', scope: known.scope });
    } else {
      setScope(known.link.scope);
      setPhase({ kind: 'ready', link: known.link, error: null });
    }
  }, []);

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (phase.kind !== 'ready') return;
    const { link } = phase;
    setPhase({ kind: 'submitting', link });
    try {
      await unsubscribe({ token: link.token, scope });
      remembered = { kind: 'done', scope };
      setPhase({ kind: 'done', scope });
    } catch (error) {
      if (unsubscribeFailure(error) === 'invalid') {
        remembered = null;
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
