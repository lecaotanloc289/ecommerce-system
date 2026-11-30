import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell } from 'lucide-react';
import { NotificationSchema, PageSchema, type Notification } from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import { Button, Popover, PopoverContent, PopoverTrigger, cn } from '@repo/ui';
import { api } from '@/auth/session';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';

/** Vendor-portal notifications only: the same user's storefront ones stay on the storefront. */
const AUDIENCE = 'VENDOR';
const NOTIFICATIONS_KEY = ['notifications', AUDIENCE] as const;
const PAGE = PageSchema(NotificationSchema);
/** Unread badge refresh (also refetched on window focus). */
const POLL_MS = 60_000;

/**
 * Topbar bell of the vendor portal (G6): unread count, the latest notifications (new order,
 * accept deadline soon, refunded) from `GET /v1/me/notifications?audience=VENDOR`; a click marks
 * one read and opens its portal link; "Mark all read" clears the vendor ones only. Read actions are
 * naturally idempotent on the API (no Idempotency-Key).
 */
export function NotificationBell() {
  const { t, locale } = useLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  const unread = useQuery({
    queryKey: [...NOTIFICATIONS_KEY, 'unread'],
    queryFn: () =>
      unwrap(
        api.GET('/v1/me/notifications/unread-count', {
          params: { query: { audience: AUDIENCE } },
        }),
      ),
    refetchInterval: POLL_MS,
  });
  const list = useQuery({
    queryKey: [...NOTIFICATIONS_KEY, 'list'],
    queryFn: () =>
      unwrap(
        api.GET('/v1/me/notifications', { params: { query: { audience: AUDIENCE, limit: 10 } } }),
      ).then((data) => PAGE.parse(data)),
    enabled: open,
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });
  const markRead = useMutation({
    mutationFn: (id: string) =>
      unwrap(api.POST('/v1/me/notifications/{id}/read', { params: { path: { id } } })),
    onSettled: refresh,
  });
  const markAll = useMutation({
    mutationFn: () =>
      unwrap(
        api.POST('/v1/me/notifications/read-all', { params: { query: { audience: AUDIENCE } } }),
      ),
    onSettled: refresh,
  });

  const count = unread.data?.count ?? 0;

  function openNotification(n: Notification) {
    if (n.readAt === null) markRead.mutate(n.id);
    setOpen(false);
    if (n.linkPath) void navigate(n.linkPath);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative"
          aria-label={
            count > 0
              ? t('admin.orderLifecycle.bellUnread', { count })
              : t('admin.orderLifecycle.bellLabel')
          }
        >
          <Bell aria-hidden />
          {count > 0 ? (
            <span
              aria-hidden
              className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-danger-solid px-1 text-center text-caption font-semibold leading-4 text-text-on-primary"
            >
              {count > 99 ? '99+' : count}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-body-s font-semibold text-text-primary">
            {t('admin.orderLifecycle.bellLabel')}
          </span>
          {count > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              loading={markAll.isPending}
              onClick={() => markAll.mutate()}
            >
              {t('admin.orderLifecycle.bellMarkAllRead')}
            </Button>
          ) : null}
        </div>
        {list.isError ? (
          <p role="alert" className="text-body-s text-danger-fg">
            {t('admin.orderLifecycle.bellLoadFailed')}
          </p>
        ) : list.data && list.data.items.length === 0 ? (
          <p className="py-4 text-center text-body-s text-text-muted">
            {t('admin.orderLifecycle.bellEmpty')}
          </p>
        ) : (
          <ul className="flex max-h-96 flex-col gap-1 overflow-y-auto">
            {(list.data?.items ?? []).map((n) => (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => openNotification(n)}
                  className={cn(
                    'flex w-full flex-col gap-0.5 rounded-md p-2 text-left hover:bg-bg-muted',
                    n.readAt === null ? 'bg-brand-soft' : '',
                  )}
                >
                  <span className="text-body-s font-semibold text-text-primary">{n.title}</span>
                  <span className="text-caption text-text-body">{n.body}</span>
                  <span className="text-caption text-text-muted">
                    {formatDateTime(n.createdAt, locale)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
