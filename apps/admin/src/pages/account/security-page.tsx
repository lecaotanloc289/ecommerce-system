import { useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  MfaRecoveryCodesSchema,
  RevokeSessionsResultSchema,
  UserSessionListSchema,
  type UserSession,
} from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import {
  Badge,
  Button,
  buttonVariants,
  Card,
  CardContent,
  CardHeader,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  toast,
} from '@repo/ui';
import { MFA_STATUS_KEY, useApplyVerifiedToken, useMfaStatus } from '@/auth/mfa';
import { api, authStore } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { LocaleSwitcher } from '@/components/locale-switcher';
import { MfaCodeForm } from '@/components/mfa/mfa-code-form';
import { MfaEnrolment } from '@/components/mfa/mfa-enrolment';
import { RecoveryCodes } from '@/components/mfa/recovery-codes';
import { useLocale } from '@/i18n/use-locale';
import { toApiError, unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';

const SESSIONS_KEY = ['me', 'sessions'] as const;

/**
 * `/security` (any signed-in user of the console): own two-step verification (turn on — opt-in
 * for shop owners, required for platform staff when the API says so —, turn off, new recovery
 * codes) and own login sessions (sign out one, or every other one).
 */
export function SecurityPage() {
  const { t } = useLocale();
  return (
    <div className="flex min-h-svh flex-col bg-bg-surface">
      <header className="flex items-center justify-between gap-2 border-b border-border-subtle bg-bg-elevated px-4 py-3 sm:px-6">
        <Link to="/" className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
          <ArrowLeft aria-hidden />
          {t('admin.security.back')}
        </Link>
        <LocaleSwitcher />
      </header>
      <main className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 sm:p-6">
        <h1 className="font-heading text-h5 font-bold text-text-primary">
          {t('admin.security.title')}
        </h1>
        <MfaSection />
        <SessionsSection />
      </main>
    </div>
  );
}

type CodeAction = 'disable' | 'regenerate';

function MfaSection() {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const status = useMfaStatus();
  const apply = useApplyVerifiedToken();
  const [enrolling, setEnrolling] = useState(false);
  const [action, setAction] = useState<CodeAction | null>(null);
  const [codes, setCodes] = useState<readonly string[] | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: MFA_STATUS_KEY });

  const disable = useApiMutation(
    async (code: string, headers) => {
      const { response, error } = await api.POST('/v1/auth/mfa/disable', {
        params: { header: headers },
        body: { code },
      });
      if (!response.ok) throw toApiError(response.status, error);
    },
    {
      retry: false,
      onSuccess: () => {
        setAction(null);
        toast.success(t('admin.security.disabled'));
        // The current token still says `verified`: get one with the new claim (platform staff
        // under the 2FA policy then see the enrolment screen).
        void authStore.getState().restoreSession();
        void refresh();
      },
    },
  );
  const regenerate = useMutation({
    retry: false,
    mutationFn: async (code: string) =>
      MfaRecoveryCodesSchema.parse(
        await unwrap(api.POST('/v1/auth/mfa/recovery-codes', { body: { code } })),
      ),
    onSuccess: (result) => {
      setAction(null);
      setCodes(result.recoveryCodes);
      void refresh();
    },
  });

  const current = action === 'disable' ? disable : regenerate;

  return (
    <Card>
      <CardHeader>
        <h2 className="font-heading text-body-l font-semibold">{t('admin.security.mfaSection')}</h2>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {status.isError ? <ErrorAlert error={status.error} /> : null}
        {status.data ? (
          <>
            <p className="text-body-s text-text-body">
              {status.data.enabled
                ? t('admin.security.mfaOn', { count: status.data.recoveryCodesRemaining })
                : t('admin.security.mfaOff')}
            </p>
            {status.data.required && !status.data.enabled ? (
              <p className="text-body-s text-text-muted">{t('admin.security.mfaRequired')}</p>
            ) : null}
            {codes ? (
              <RecoveryCodes codes={codes} onDone={() => setCodes(null)} />
            ) : status.data.enabled ? (
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" onClick={() => setAction('regenerate')}>
                  {t('admin.security.regenerate')}
                </Button>
                <Button variant="destructive" onClick={() => setAction('disable')}>
                  {t('admin.security.disable')}
                </Button>
              </div>
            ) : enrolling ? (
              <MfaEnrolment
                description={t('admin.mfa.enrolOptional')}
                onDone={async (token) => {
                  setEnrolling(false);
                  await apply(token);
                }}
              />
            ) : (
              <Button className="self-start" onClick={() => setEnrolling(true)}>
                {t('admin.security.enable')}
              </Button>
            )}
          </>
        ) : null}
      </CardContent>
      <Dialog open={action !== null} onOpenChange={(open) => !open && setAction(null)}>
        <DialogContent>
          {action ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {action === 'disable'
                    ? t('admin.security.disableTitle')
                    : t('admin.security.regenerateTitle')}
                </DialogTitle>
                <DialogDescription>
                  {action === 'disable'
                    ? t('admin.security.disableDescription')
                    : t('admin.security.regenerateDescription')}
                </DialogDescription>
              </DialogHeader>
              <MfaCodeForm
                submitLabel={
                  action === 'disable'
                    ? t('admin.security.disable')
                    : t('admin.security.regenerate')
                }
                pending={current.isPending}
                error={current.error}
                onSubmit={(code) => current.mutate(code)}
              />
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function SessionsSection() {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: SESSIONS_KEY,
    queryFn: async () =>
      UserSessionListSchema.parse(await unwrap(api.GET('/v1/me/sessions'))).items,
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: SESSIONS_KEY });

  const revoke = useApiMutation(
    async (id: string, headers) => {
      const { response, error } = await api.DELETE('/v1/me/sessions/{id}', {
        params: { path: { id }, header: headers },
      });
      if (!response.ok) throw toApiError(response.status, error);
    },
    { onSettled: invalidate },
  );
  const revokeOthers = useApiMutation(
    async (_: void, headers) =>
      RevokeSessionsResultSchema.parse(
        await unwrap(api.POST('/v1/me/sessions/revoke-all', { params: { header: headers } })),
      ),
    {
      onSuccess: (result) =>
        toast.success(t('admin.security.signedOutOthers', { count: result.revoked })),
      onSettled: invalidate,
    },
  );

  const appLabel = (session: UserSession) =>
    session.app === 'web'
      ? t('admin.security.appWeb')
      : session.app === 'admin'
        ? t('admin.security.appAdmin')
        : t('admin.security.appUnknown');

  return (
    <Card>
      <CardHeader className="flex flex-col gap-1">
        <h2 className="font-heading text-body-l font-semibold">
          {t('admin.security.sessionsSection')}
        </h2>
        <p className="text-body-s text-text-muted">{t('admin.security.sessionsHint')}</p>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {sessions.isError ? <ErrorAlert error={sessions.error} /> : null}
        {revoke.isError ? <ErrorAlert error={revoke.error} /> : null}
        {revokeOthers.isError ? <ErrorAlert error={revokeOthers.error} /> : null}
        <ul aria-label={t('admin.security.sessionsSection')} className="flex flex-col gap-2">
          {(sessions.data ?? []).map((session) => (
            <li
              key={session.id}
              className="flex flex-col gap-2 rounded-md border border-border-subtle p-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-body-s font-semibold text-text-primary">
                    {appLabel(session)}
                  </span>
                  {session.current ? (
                    <Badge variant="brand">{t('admin.security.current')}</Badge>
                  ) : null}
                  {session.mfaVerified ? (
                    <Badge variant="neutral">{t('admin.security.verifiedBadge')}</Badge>
                  ) : null}
                </div>
                <span className="truncate text-caption text-text-muted">
                  {session.userAgent ?? t('admin.security.unknownDevice')}
                </span>
                <span className="text-caption text-text-muted">
                  {t('admin.security.lastUsed')}:{' '}
                  {session.lastUsedAt ? formatDateTime(session.lastUsedAt, locale) : '—'}
                  {session.ip ? ` · ${t('admin.security.ip')}: ${session.ip}` : ''}
                </span>
              </div>
              {session.current ? null : (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={revoke.isPending && revoke.variables === session.id}
                  onClick={() => revoke.mutate(session.id)}
                >
                  {t('admin.security.signOut')}
                </Button>
              )}
            </li>
          ))}
        </ul>
        {(sessions.data ?? []).some((session) => !session.current) ? (
          <Button
            variant="destructive"
            className="self-start"
            loading={revokeOthers.isPending}
            onClick={() => revokeOthers.mutate()}
          >
            {t('admin.security.signOutOthers')}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}
