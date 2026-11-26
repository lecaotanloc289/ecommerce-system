'use client';

import * as React from 'react';
import { createUnreadStore } from '@/lib/notifications';

/**
 * The tab's unread-notification count (module singleton, like the auth store): written by the
 * navbar bell's poll and by `/account/notifications` when it marks notifications read.
 */
export const unreadNotifications = createUnreadStore();

const getServerSnapshot = () => null;

/** Unread count, or null while unknown (signed out, not loaded yet, or the read failed). */
export function useUnreadCount(): number | null {
  return React.useSyncExternalStore(
    unreadNotifications.subscribe,
    unreadNotifications.get,
    getServerSnapshot,
  );
}
