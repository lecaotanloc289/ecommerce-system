import { useRef, useState } from 'react';
import { useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import { ZaloLoginStartSchema, ZaloLoginStateSchema, type ZaloLoginState } from '@repo/core';
import { Alert, AlertDescription, Button, toast } from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { useLocale } from '@/i18n/use-locale';
import { isTransientError, unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';

export const ZALO_ACCOUNT_KEY = ['vendor', 'zalo', 'account'] as const;

/** How often the login state is read while the flow is live (server docs: ~1 s). */
export const ZALO_LOGIN_POLL_MS = 1000;

/** Consecutive transient failures (offline, 5xx, 429) after which polling stops and the error shows. */
export const ZALO_LOGIN_MAX_TRANSIENT_FAILURES = 5;

const FINAL_STATES: ReadonlySet<ZaloLoginState['state']> = new Set([
  'SUCCESS',
  'EXPIRED',
  'DECLINED',
  'FAILED',
]);

/**
 * Keep polling while the flow is live (PENDING / QR_READY / SCANNED) or after a transient error;
 * stop on a final state or a definite error (404 = the request expired). After
 * `ZALO_LOGIN_MAX_TRANSIENT_FAILURES` failures in a row the query is disabled and the error shown. TanStack skips interval
 * ticks while the tab is hidden (`refetchIntervalInBackground` false) and stops on unmount.
 */
function pollInterval(query: Query<ZaloLoginState>): number | false {
  const { data, error } = query.state;
  if (error && !isTransientError(error)) return false;
  if (data && FINAL_STATES.has(data.state)) return false;
  return ZALO_LOGIN_POLL_MS;
}

/**
 * "Connect" / "Reconnect" button + QR sign-in of the shop's Zalo account (**owner only**):
 * `POST /v1/vendor/zalo/login-requests`, then poll `GET …/login-requests/:loginId`. The QR is a
 * `data:image/…` URL rendered as an `<img>`; the panel closes itself on SUCCESS.
 */
export function ZaloConnect({
  label,
  replacesAccount,
}: {
  label: string;
  /** The shop already has a linked account, which a successful sign-in replaces. */
  replacesAccount: boolean;
}) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);
  const [loginId, setLoginId] = useState<string | null>(null);
  const [transientFailures, setTransientFailures] = useState(0);
  /** The login this panel shows; a response for an older (cancelled) one must not act on it. */
  const activeLogin = useRef<string | null>(null);
  const gaveUp = transientFailures >= ZALO_LOGIN_MAX_TRANSIENT_FAILURES;

  const start = useApiMutation(
    (_: void, headers) =>
      unwrap(api.POST('/v1/vendor/zalo/login-requests', { params: { header: headers } })).then(
        (data) => ZaloLoginStartSchema.parse(data),
      ),
    {
      onSuccess: (data) => {
        activeLogin.current = data.loginId;
        setLoginId(data.loginId);
      },
    },
  );

  const login = useQuery({
    queryKey: ['vendor', 'zalo', 'login', loginId],
    enabled: isOpen && loginId !== null && !gaveUp,
    queryFn: async () => {
      const id = loginId ?? '';
      let state: ZaloLoginState;
      try {
        state = ZaloLoginStateSchema.parse(
          await unwrap(
            api.GET('/v1/vendor/zalo/login-requests/{loginId}', {
              params: { path: { loginId: id } },
            }),
          ),
        );
      } catch (error) {
        if (activeLogin.current === id && isTransientError(error)) {
          setTransientFailures((count) => count + 1);
        }
        throw error;
      }
      if (activeLogin.current !== id) return state; // cancelled while the request was in flight
      setTransientFailures(0);
      if (state.state === 'SUCCESS') {
        activeLogin.current = null;
        toast.success(t('admin.zalo.login.connected', { name: state.displayName }));
        setIsOpen(false);
        setLoginId(null);
        await queryClient.invalidateQueries({ queryKey: ZALO_ACCOUNT_KEY });
      }
      return state;
    },
    refetchInterval: pollInterval,
    staleTime: 0,
    gcTime: 0, // a QR image is never reused from the cache
    retry: false, // the next tick is the retry
  });

  function begin() {
    activeLogin.current = null;
    setTransientFailures(0);
    setLoginId(null);
    setIsOpen(true);
    start.mutate();
  }

  function close() {
    activeLogin.current = null;
    setIsOpen(false);
    setLoginId(null);
    start.reset();
  }

  if (!isOpen) return <Button onClick={begin}>{label}</Button>;

  const state = loginId === null ? undefined : login.data;
  const definiteError =
    start.error ?? (login.error && (gaveUp || !isTransientError(login.error)) ? login.error : null);
  const isOver = definiteError !== null || (state !== undefined && FINAL_STATES.has(state.state));

  return (
    <section
      aria-labelledby="zalo-login-heading"
      className="flex w-full flex-col gap-3 rounded-md border border-border-subtle bg-bg-surface p-4"
    >
      <h3 id="zalo-login-heading" className="text-body-m font-semibold text-text-primary">
        {t('admin.zalo.login.heading')}
      </h3>
      <div role="status" aria-live="polite" className="flex flex-col gap-3">
        {definiteError ? null : <LoginStateView state={state} />}
      </div>
      {definiteError ? <ErrorAlert error={definiteError} /> : null}
      {state?.state === 'FAILED' || state?.state === 'EXPIRED' || state?.state === 'DECLINED' ? (
        <Alert variant="danger">
          <AlertDescription>{finalMessage(state, t)}</AlertDescription>
        </Alert>
      ) : null}
      {replacesAccount ? (
        <p className="text-body-s text-text-muted">{t('admin.zalo.login.replaceHint')}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {isOver ? (
          <Button loading={start.isPending} onClick={begin}>
            {t('admin.zalo.login.retry')}
          </Button>
        ) : null}
        <Button variant="secondary" onClick={close}>
          {t('admin.zalo.login.cancel')}
        </Button>
      </div>
    </section>
  );
}

function LoginStateView({ state }: { state: ZaloLoginState | undefined }) {
  const { t } = useLocale();
  if (!state || state.state === 'PENDING') {
    return <p className="text-body-s text-text-muted">{t('admin.zalo.login.pending')}</p>;
  }
  if (state.state === 'QR_READY') {
    return (
      <>
        <img
          src={state.qrImage}
          alt={t('admin.zalo.login.qrAlt')}
          width={224}
          height={224}
          className="size-56 rounded-md border border-border-subtle bg-white p-2"
        />
        <p className="text-body-s text-text-body">{t('admin.zalo.login.scanHint')}</p>
      </>
    );
  }
  if (state.state === 'SCANNED') {
    return (
      <p className="text-body-s text-text-body">
        {t('admin.zalo.login.scanned', { name: state.displayName })}
      </p>
    );
  }
  return null;
}

function finalMessage(
  state: Extract<ZaloLoginState, { state: 'FAILED' | 'EXPIRED' | 'DECLINED' }>,
  t: ReturnType<typeof useLocale>['t'],
): string {
  if (state.state === 'EXPIRED') return t('admin.zalo.login.expired');
  if (state.state === 'DECLINED') return t('admin.zalo.login.declined');
  return state.reason === 'already-linked'
    ? t('admin.zalo.login.alreadyLinked')
    : t('admin.zalo.login.failed');
}
