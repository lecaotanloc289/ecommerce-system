import type { Notification } from '@repo/core';

/**
 * Pure state helpers for the navbar notification bell and `/account/notifications`
 * (server `GET /v1/me/notifications…`).
 */

/** Append an older page, skipping ids already shown (a notification may arrive between pages). */
export function appendNotifications(
  shown: readonly Notification[],
  page: readonly Notification[],
): Notification[] {
  const seen = new Set(shown.map((n) => n.id));
  return [...shown, ...page.filter((n) => !seen.has(n.id))];
}

/** Replace one notification with the server's copy (after `POST …/:id/read`). */
export function replaceNotification(
  shown: readonly Notification[],
  updated: Notification,
): Notification[] {
  return shown.map((n) => (n.id === updated.id ? updated : n));
}

/** Local mirror of `POST /me/notifications/read-all`: every unread one gets `readAt = now`. */
export function markAllRead(shown: readonly Notification[], nowIso: string): Notification[] {
  return shown.map((n) => (n.readAt === null ? { ...n, readAt: nowIso } : n));
}

/** Text of the bell's badge: nothing at 0, capped at "99+". */
export function unreadBadge(count: number | null): string | null {
  if (count === null || count <= 0) return null;
  return count > 99 ? '99+' : String(count);
}

/** How often the bell re-reads the unread count while the tab is visible. */
export const UNREAD_POLL_MS = 60_000;

type Listener = () => void;

/**
 * The unread count shared by the bell and the notifications page (`null` = unknown / signed
 * out). A tiny external store for `useSyncExternalStore`, so the notifications page can update the
 * badge (read all → 0, mark one → re-read) without waiting for the bell's next poll.
 */
// Function-typed properties, not methods: `useUnreadCount` hands `get` / `subscribe` to
// useSyncExternalStore unbound (the implementation never uses `this`).
export interface UnreadStore {
  get: () => number | null;
  set: (count: number | null) => void;
  subscribe: (listener: Listener) => () => void;
}

export function createUnreadStore(): UnreadStore {
  let count: number | null = null;
  const listeners = new Set<Listener>();
  const set = (next: number | null) => {
    if (next === count) return;
    count = next;
    for (const listener of listeners) listener();
  };
  return {
    get: () => count,
    set,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The page visibility seam of `startVisiblePolling` (the real `document` in the browser). */
export interface VisibilitySource {
  isVisible(): boolean;
  /** Calls `listener` whenever visibility changes; returns the unsubscribe. */
  onChange(listener: () => void): () => void;
}

export interface VisiblePollingOptions {
  run: () => void;
  intervalMs: number;
  visibility: VisibilitySource;
  /** Injected in tests. */
  setInterval?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval?: (id: ReturnType<typeof setInterval>) => void;
}

/**
 * Call `run` now (if the page is visible) and every `intervalMs` while it stays visible. Hidden
 * → the timer stops; visible again → one immediate `run` and the timer restarts. Returns `stop`.
 */
export function startVisiblePolling(options: VisiblePollingOptions): () => void {
  const setTimer = options.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = options.clearInterval ?? ((id) => clearInterval(id));
  let timer: ReturnType<typeof setInterval> | null = null;

  const pause = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
  };
  const resume = () => {
    if (timer !== null) return;
    options.run();
    timer = setTimer(options.run, options.intervalMs);
  };
  const sync = () => (options.visibility.isVisible() ? resume() : pause());

  const unsubscribe = options.visibility.onChange(sync);
  sync();
  return () => {
    unsubscribe();
    pause();
  };
}
