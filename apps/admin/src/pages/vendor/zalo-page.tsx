import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ZaloAccountResponseSchema, type ZaloAccount, type ZaloAccountStatus } from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import { Button, toast } from '@repo/ui';
import { hasAnyRole, VENDOR_OWNER_ROLES } from '@/auth/roles';
import { api, useCurrentUser } from '@/auth/session';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { StatusPill, type StatusTone } from '@/components/status-badge';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import { ZALO_ACCOUNT_KEY, ZaloConnect } from './zalo-login';
import { ZaloLogSection } from './zalo-log';
import { ZaloTemplatesSection } from './zalo-templates';

const ACCOUNT_TONE: Record<ZaloAccountStatus, StatusTone> = {
  ACTIVE: 'success',
  EXPIRED: 'warning',
  DISCONNECTED: 'neutral',
};

/**
 * `/vendor/zalo` — the shop's Zalo account (QR connect + disconnect: **owner only**), message
 * templates per event and the delivery log (owner + staff). The API never returns the Zalo
 * credentials or user id; the account is parsed with the core schema, which keeps public fields only.
 */
export function ZaloPage() {
  const { t } = useLocale();
  return (
    <>
      <PageHeader title={t('admin.zalo.title')} description={t('admin.zalo.description')} />
      <ZaloAccountSection />
      <ZaloTemplatesSection />
      <ZaloLogSection />
    </>
  );
}

function ZaloAccountSection() {
  const { t, locale } = useLocale();
  const me = useCurrentUser();
  const isOwner = hasAnyRole(me.roles, VENDOR_OWNER_ROLES);
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  const account = useQuery({
    queryKey: ZALO_ACCOUNT_KEY,
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/zalo/account')).then(
        (data) => ZaloAccountResponseSchema.parse(data).account,
      ),
  });

  const disconnect = useApiMutation(
    (_: void, headers) =>
      unwrap(api.POST('/v1/vendor/zalo/account/disconnect', { params: { header: headers } })),
    {
      onSuccess: async () => {
        setConfirming(false);
        toast.success(t('admin.zalo.account.disconnected'));
        await queryClient.invalidateQueries({ queryKey: ZALO_ACCOUNT_KEY });
      },
    },
  );

  const current: ZaloAccount | null = account.data ?? null;
  const isLinked = current !== null && current.status !== 'DISCONNECTED';

  return (
    <section
      aria-labelledby="zalo-account-heading"
      className="mb-8 rounded-lg border border-border-subtle bg-bg-elevated p-4"
    >
      <h2
        id="zalo-account-heading"
        className="mb-3 font-heading text-body-l font-semibold text-text-primary"
      >
        {t('admin.zalo.account.heading')}
      </h2>
      {account.error ? <ErrorAlert error={account.error} /> : null}
      {account.isPending ? (
        <p role="status" className="text-body-s text-text-muted">
          {t('admin.table.loading')}
        </p>
      ) : null}
      {/* Kept on a failed refetch (data stays), so an open QR panel is not unmounted. */}
      {account.data !== undefined ? (
        <div className="flex flex-col gap-4">
          {isLinked && current ? (
            <div className="flex flex-wrap items-center gap-3">
              {current.avatarUrl ? (
                <img
                  src={current.avatarUrl}
                  alt=""
                  width={40}
                  height={40}
                  className="size-10 rounded-full object-cover"
                />
              ) : null}
              <div className="flex flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  {current.displayName ? (
                    <span className="font-semibold text-text-primary">{current.displayName}</span>
                  ) : null}
                  <StatusPill tone={ACCOUNT_TONE[current.status]}>
                    {t(`admin.zalo.accountStatus.${current.status}`)}
                  </StatusPill>
                </div>
                <dl className="flex flex-wrap gap-x-4 text-body-s text-text-muted">
                  {current.lastLoginAt ? (
                    <div className="flex gap-1">
                      <dt>{t('admin.zalo.account.lastLogin')}:</dt>
                      <dd>{formatDateTime(current.lastLoginAt, locale)}</dd>
                    </div>
                  ) : null}
                  {current.lastSeenAt ? (
                    <div className="flex gap-1">
                      <dt>{t('admin.zalo.account.lastSeen')}:</dt>
                      <dd>{formatDateTime(current.lastSeenAt, locale)}</dd>
                    </div>
                  ) : null}
                </dl>
              </div>
            </div>
          ) : (
            <p className="text-body-s text-text-muted">{t('admin.zalo.account.notConnected')}</p>
          )}
          {current?.status === 'EXPIRED' ? (
            <p className="text-body-s text-warning-fg">{t('admin.zalo.account.expiredHint')}</p>
          ) : null}
          {isOwner ? (
            <div className="flex flex-wrap items-start gap-2">
              <ZaloConnect
                label={t(isLinked ? 'admin.zalo.account.reconnect' : 'admin.zalo.account.connect')}
                replacesAccount={isLinked}
              />
              {isLinked ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    disconnect.reset();
                    setConfirming(true);
                  }}
                >
                  {t('admin.zalo.account.disconnect')}
                </Button>
              ) : null}
            </div>
          ) : (
            <p className="text-body-s text-text-muted">{t('admin.zalo.account.ownerOnly')}</p>
          )}
        </div>
      ) : null}
      <ConfirmDialog
        open={confirming}
        title={t('admin.zalo.account.disconnectTitle')}
        description={t('admin.zalo.account.disconnectDescription')}
        confirmLabel={t('admin.zalo.account.disconnect')}
        pending={disconnect.isPending}
        error={disconnect.error}
        onConfirm={() => disconnect.mutate()}
        onClose={() => setConfirming(false)}
      />
    </section>
  );
}
