'use client';

import * as React from 'react';
import { fetchUnreadCount } from '@/lib/api/crm';
import { createUnreadStore } from '@/lib/notifications';

/**
 * The tab's unread-notification count (module singleton, like the auth store): written by the
 * navbar bell's poll and by `/account/notifications` when it marks notifications read.
 */
export const unreadNotifications = createUnreadStore();

const getServerSnapshot = () => null;

/** Re-read the count from the API (after marking read); a failure keeps the current value. */
export function refreshUnreadCount(): void {
  fetchUnreadCount().then(
    (count) => unreadNotifications.set(count),
    () => undefined,
  );
}

/** Unread count, or null while unknown (signed out, not loaded yet, or the read failed). */
export function useUnreadCount(): number | null {
  return React.useSyncExternalStore(
    unreadNotifications.subscribe,
    unreadNotifications.get,
    getServerSnapshot,
  );
}
