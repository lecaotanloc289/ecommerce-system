'use client';

import * as React from 'react';
import type { Notification } from '@repo/core';
import { Button, Card } from '@repo/ui';
import { formatDateTime } from '@repo/i18n';
import { Link } from '@/i18n/navigation';
import { useLocale } from '@/i18n/use-locale';
import { describeError } from '@/lib/api/error-message';
import { fetchNotifications, markAllNotificationsRead, markNotificationRead } from '@/lib/api/crm';
import { appendNotifications, markAllRead, replaceNotification } from '@/lib/notifications';
import { cn } from '@/lib/utils';
import { useAuth } from '@/store/auth-provider';
import {
  refreshUnreadCount,
  unreadNotifications,
  useUnreadCount,
} from '@/store/unread-notifications';

/**
 * `/account/notifications`: the user's in-app notifications, newest first (cursor "show older"),
 * mark one read (also when its link is followed) and mark all read. Keeps the navbar badge in
 * step through the shared unread store.
 */
export function NotificationList() {
  const { locale, t } = useLocale();
  const { user } = useAuth();
  const unread = useUnreadCount();
  const [items, setItems] = React.useState<Notification[] | null>(null);
  const [nextCursor, setNextCursor] = React.useState<string | null>(null);
  const [loadFailed, setLoadFailed] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  // Ids with a mark-read request in flight: the ref guards double clicks (title link + button)
  // synchronously, the state drives the spinners.
  const marking = React.useRef(new Set<string>());
  const [busyIds, setBusyIds] = React.useState<ReadonlySet<string>>(new Set());
  const [markingAll, setMarkingAll] = React.useState(false);
  const [actionError, setActionError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let cancelled = false;
    fetchNotifications().then(
      (page) => {
        if (cancelled) return;
        setItems(page.items);
        setNextCursor(page.nextCursor);
        setLoadFailed(false);
      },
      () => {
        if (!cancelled) setLoadFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const loadMore = async () => {
    if (!nextCursor) return;
    setLoadingMore(true);
    setLoadFailed(false);
    try {
      const page = await fetchNotifications(nextCursor);
      setItems((prev) => appendNotifications(prev ?? [], page.items));
      setNextCursor(page.nextCursor);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoadingMore(false);
    }
  };

  const markOne = async (notification: Notification) => {
    const { id } = notification;
    if (notification.readAt !== null || marking.current.has(id)) return;
    marking.current.add(id);
    setBusyIds(new Set(marking.current));
    setActionError(null);
    try {
      const updated = await markNotificationRead(id);
      setItems((prev) => (prev ? replaceNotification(prev, updated) : prev));
      // Re-read rather than decrement: it may already have been read in another tab.
      refreshUnreadCount();
    } catch (error) {
      setActionError(describeError(locale, error));
    } finally {
      marking.current.delete(id);
      setBusyIds(new Set(marking.current));
    }
  };

  const markEverything = async () => {
    setMarkingAll(true);
    setActionError(null);
    try {
      await markAllNotificationsRead();
      setItems((prev) => (prev ? markAllRead(prev, new Date().toISOString()) : prev));
      unreadNotifications.set(0);
    } catch (error) {
      setActionError(describeError(locale, error));
    } finally {
      setMarkingAll(false);
    }
  };

  const anyUnreadShown = items?.some((n) => n.readAt === null) ?? false;
  const canMarkAll = anyUnreadShown || (unread ?? 0) > 0;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        <Button
          variant="secondary"
          size="sm"
          disabled={!canMarkAll}
          loading={markingAll}
          onClick={() => void markEverything()}
        >
          {t('customerCrm.notifications.markAllRead')}
        </Button>
      </div>

      {actionError ? (
        <p role="alert" className="text-body-m text-danger-fg">
          {actionError}
        </p>
      ) : null}

      {items === null && !loadFailed ? (
        <p role="status" className="text-body-m text-text-muted">
          {t('common.loading')}
        </p>
      ) : null}
      {items?.length === 0 ? (
        <p className="text-body-m text-text-muted">{t('customerCrm.notifications.empty')}</p>
      ) : null}

      {items && items.length > 0 ? (
        <ul className="flex flex-col gap-3">
          {items.map((n) => {
            const isUnread = n.readAt === null;
            return (
              <li key={n.id}>
                <Card
                  className={cn(
                    'flex flex-wrap items-start justify-between gap-3 p-4',
                    isUnread && 'border-brand-solid',
                  )}
                >
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <p className="flex items-center gap-2">
                      {isUnread ? (
                        <span className="inline-flex items-center rounded-full bg-brand-soft px-2 text-body-s font-semibold text-brand-text">
                          {t('customerCrm.notifications.unread')}
                        </span>
                      ) : null}
                      {n.linkPath ? (
                        <Link
                          href={n.linkPath}
                          onClick={() => void markOne(n)}
                          className="text-body-l font-semibold text-text-primary hover:text-brand-text"
                        >
                          {n.title}
                        </Link>
                      ) : (
                        <span className="text-body-l font-semibold text-text-primary">
                          {n.title}
                        </span>
                      )}
                    </p>
                    <p className="whitespace-pre-line break-words text-body-m text-text-body">
                      {n.body}
                    </p>
                    <p className="text-body-s text-text-muted">
                      <time dateTime={n.createdAt}>{formatDateTime(n.createdAt, locale)}</time>
                    </p>
                  </div>
                  {isUnread ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={busyIds.has(n.id)}
                      aria-label={t('customerCrm.notifications.markReadNamed', { title: n.title })}
                      onClick={() => void markOne(n)}
                    >
                      {t('customerCrm.notifications.markRead')}
                    </Button>
                  ) : null}
                </Card>
              </li>
            );
          })}
        </ul>
      ) : null}

      {loadFailed ? (
        <p role="alert" className="text-body-m text-danger-fg">
          {t('customerCrm.notifications.loadFailed')}
        </p>
      ) : null}
      {nextCursor ? (
        <div>
          <Button variant="secondary" loading={loadingMore} onClick={() => void loadMore()}>
            {t('customerCrm.notifications.loadMore')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
