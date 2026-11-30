import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDateTime } from '@repo/i18n';
import { Alert, AlertDescription, Badge, Button, Card, toast } from '@repo/ui';
import { api, useCurrentUser } from '@/auth/session';
import { ROLE_LABEL_KEYS } from '@/auth/roles';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ConfirmReasonDialog } from '@/components/confirm-reason-dialog';
import { ErrorAlert } from '@/components/error-alert';
import { PageHeader } from '@/components/page-header';
import { StatusBadge } from '@/components/status-badge';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import { UserStatusPill } from './user-status';

const USERS_KEY = ['platform', 'users'] as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-body-s text-text-muted">{label}</dt>
      <dd className="text-body-m text-text-primary">{children}</dd>
    </div>
  );
}

/**
 * `/platform/users/:id` (admin only, decision G7): account status, ban details, terms acceptance,
 * orders and shops, with Ban (reason) / Lift ban. The API refuses banning yourself, a platform
 * admin or a deleted account; the buttons are hidden in those cases too.
 */
export function UserDetailPage() {
  const { id = '' } = useParams();
  const { t, locale } = useLocale();
  const me = useCurrentUser();
  const queryClient = useQueryClient();
  const [dialog, setDialog] = useState<'ban' | 'unban' | null>(null);

  const query = useQuery({
    queryKey: [...USERS_KEY, 'detail', id],
    queryFn: () => unwrap(api.GET('/v1/platform/users/{id}', { params: { path: { id } } })),
    enabled: id !== '',
  });

  const done = (message: string) => {
    setDialog(null);
    toast.success(message);
    void queryClient.invalidateQueries({ queryKey: USERS_KEY });
  };

  const ban = useApiMutation(
    (reason: string, headers) =>
      unwrap(
        api.POST('/v1/platform/users/{id}/ban', {
          params: { path: { id }, header: headers },
          body: { reason },
        }),
      ),
    { onSuccess: () => done(t('admin.platform.users.banned')) },
  );
  const unban = useApiMutation(
    (_: undefined, headers) =>
      unwrap(
        api.POST('/v1/platform/users/{id}/unban', { params: { path: { id }, header: headers } }),
      ),
    { onSuccess: () => done(t('admin.platform.users.unbanned')) },
  );

  const back = (
    <Link to="/platform/users" className="text-body-s font-medium text-brand-text hover:underline">
      {t('admin.platform.users.back')}
    </Link>
  );

  if (query.isPending) {
    return (
      <>
        <PageHeader title={t('admin.platform.users.detailTitle')} actions={back} />
        <p role="status" className="text-body-m text-text-muted">
          {t('admin.platform.common.loading')}
        </p>
      </>
    );
  }
  if (query.isError) {
    return (
      <>
        <PageHeader title={t('admin.platform.users.detailTitle')} actions={back} />
        <ErrorAlert error={query.error} />
      </>
    );
  }

  const user = query.data;
  const none = t('admin.platform.common.none');
  const isAdmin = user.roles.includes('PLATFORM_ADMIN');
  const canBan = user.status === 'ACTIVE' && user.id !== me.id && !isAdmin;
  const canUnban = user.status === 'BANNED';

  return (
    <>
      <PageHeader
        title={user.name || t('admin.platform.users.detailTitle')}
        {...(user.email ? { description: user.email } : {})}
        actions={
          <>
            {back}
            {canBan ? (
              <Button
                size="sm"
                variant="destructive"
                onClick={() => {
                  ban.reset();
                  setDialog('ban');
                }}
              >
                {t('admin.platform.users.ban')}
              </Button>
            ) : null}
            {canUnban ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  unban.reset();
                  setDialog('unban');
                }}
              >
                {t('admin.platform.users.unban')}
              </Button>
            ) : null}
          </>
        }
      />

      {user.status === 'DELETED' ? (
        <Alert variant="neutral" className="mb-4">
          <AlertDescription>{t('admin.platform.users.deletedNotice')}</AlertDescription>
        </Alert>
      ) : null}

      <Card className="p-5">
        <dl className="grid gap-4 sm:grid-cols-2">
          <Field label={t('admin.platform.users.status')}>
            <UserStatusPill status={user.status} />
          </Field>
          <Field label={t('admin.platform.users.roles')}>
            <span className="flex flex-wrap gap-1">
              {user.roles.length === 0
                ? none
                : user.roles.map((role) => (
                    <Badge key={role} variant="neutral">
                      {t(ROLE_LABEL_KEYS[role])}
                    </Badge>
                  ))}
            </span>
          </Field>
          <Field label={t('admin.platform.users.joined')}>
            {formatDateTime(user.createdAt, locale)}
          </Field>
          <Field label={t('admin.platform.users.orderCount')}>{user.orderCount}</Field>
          <Field label={t('admin.platform.users.terms')}>
            {user.termsVersion && user.termsAcceptedAt
              ? t('admin.platform.users.termsValue', {
                  version: user.termsVersion,
                  date: formatDateTime(user.termsAcceptedAt, locale),
                })
              : t('admin.platform.users.termsNever')}
          </Field>
          <Field label={t('admin.platform.users.ownedShops')}>
            {user.ownedVendors.length === 0 ? (
              t('admin.platform.users.noShops')
            ) : (
              <span className="flex flex-col gap-1">
                {user.ownedVendors.map((vendor) => (
                  <span key={vendor.id} className="flex items-center gap-2">
                    {vendor.displayName} <StatusBadge status={vendor.status} />
                  </span>
                ))}
              </span>
            )}
          </Field>
          {user.status === 'BANNED' ? (
            <>
              <Field label={t('admin.platform.users.bannedAt')}>
                {user.bannedAt ? formatDateTime(user.bannedAt, locale) : none}
              </Field>
              <Field label={t('admin.platform.users.bannedBy')}>{user.bannedByName ?? none}</Field>
              <Field label={t('admin.platform.users.banReason')}>{user.bannedReason ?? none}</Field>
            </>
          ) : null}
          {user.deletedAt ? (
            <Field label={t('admin.platform.users.deletedAt')}>
              {formatDateTime(user.deletedAt, locale)}
            </Field>
          ) : null}
        </dl>
      </Card>

      <ConfirmReasonDialog
        open={dialog === 'ban'}
        onOpenChange={(open) => setDialog(open ? 'ban' : null)}
        title={t('admin.platform.users.banTitle')}
        description={t('admin.platform.users.banDescription')}
        confirmLabel={t('admin.platform.users.banConfirm')}
        destructive
        pending={ban.isPending}
        error={ban.error}
        onConfirm={(reason) => ban.mutate(reason)}
      />
      <ConfirmDialog
        open={dialog === 'unban'}
        title={t('admin.platform.users.unbanTitle')}
        description={t('admin.platform.users.unbanDescription')}
        confirmLabel={t('admin.platform.users.unbanConfirm')}
        pending={unban.isPending}
        error={unban.error}
        onConfirm={() => unban.mutate(undefined)}
        onClose={() => setDialog(null)}
      />
    </>
  );
}
