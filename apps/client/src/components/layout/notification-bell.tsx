'use client';

import * as React from 'react';
import { Bell } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { useT } from '@/i18n/use-locale';
import { fetchUnreadCount } from '@/lib/api/crm';
import { UNREAD_POLL_MS, startVisiblePolling, unreadBadge } from '@/lib/notifications';
import { useAuth } from '@/store/auth-provider';
import { unreadNotifications, useUnreadCount } from '@/store/unread-notifications';

const documentVisibility = {
  isVisible: () => document.visibilityState === 'visible',
  onChange: (listener: () => void) => {
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  },
};

/**
 * Navbar bell for signed-in users: unread count (`GET /v1/me/notifications/unread-count`,
 * re-read every minute only while the tab is visible, at once when it becomes visible again),
 * linking to `/account/notifications`. Renders nothing for guests.
 */
export function NotificationBell() {
  const t = useT();
  const { status, user } = useAuth();
  const count = useUnreadCount();
  const userId = status === 'authenticated' ? (user?.id ?? null) : null;

  React.useEffect(() => {
    if (userId === null) {
      unreadNotifications.set(null);
      return;
    }
    let active = true;
    const stop = startVisiblePolling({
      intervalMs: UNREAD_POLL_MS,
      visibility: documentVisibility,
      run: () => {
        fetchUnreadCount().then(
          (next) => {
            if (active) unreadNotifications.set(next);
          },
          // A failed poll keeps the last count; the next tick retries.
          () => undefined,
        );
      },
    });
    return () => {
      active = false;
      stop();
    };
  }, [userId]);

  if (userId === null) return null;
  const badge = unreadBadge(count);
  return (
    <Link
      href="/account/notifications"
      aria-label={
        badge ? t('customerCrm.bell.labelUnread', { count: badge }) : t('customerCrm.bell.label')
      }
      className="inline-flex size-9 items-center justify-center rounded-md text-text-body transition-colors hover:bg-bg-muted hover:text-brand-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
    >
      <span className="relative">
        <Bell className="size-5" aria-hidden />
        {badge ? (
          <span
            aria-hidden
            className="absolute -right-2 -top-2 inline-flex min-w-4 items-center justify-center rounded-full bg-danger-solid px-1 text-[10px] font-bold leading-4 text-text-on-primary"
          >
            {badge}
          </span>
        ) : null}
      </span>
    </Link>
  );
}
