import { describe, expect, it, vi } from 'vitest';
import { NotificationSchema, VendorPreferenceSchema, type Notification } from '@repo/core';
import { ApiError } from '../src/lib/api/errors';
import {
  appendNotifications,
  createUnreadStore,
  markAllRead,
  replaceNotification,
  startVisiblePolling,
  unreadBadge,
} from '../src/lib/notifications';
import {
  createUnsubscribeMemory,
  hrefWithoutToken,
  parseUnsubscribeLink,
  unsubscribeFailure,
  unsubscribeScopeChoices,
} from '../src/lib/unsubscribe';
import { preferenceUpdate, receives, replacePreference } from '../src/lib/vendor-preferences';

const TOKEN = 'A'.repeat(42) + '_';
const id = (n: number) => `01JD${String(n).padStart(22, '0')}`;

function notification(n: number, overrides: Partial<Record<string, unknown>> = {}): Notification {
  return NotificationSchema.parse({
    id: id(n),
    type: 'CRM',
    audience: 'CUSTOMER',
    vendorId: null,
    data: null,
    title: `Title ${n}`,
    body: 'Body',
    linkPath: null,
    readAt: null,
    createdAt: '2026-11-26T10:00:00.000Z',
    ...overrides,
  });
}

describe('unsubscribe link', () => {
  it('reads a well-formed token and scope', () => {
    expect(parseUnsubscribeLink(new URLSearchParams({ token: TOKEN, scope: 'ALL' }))).toEqual({
      token: TOKEN,
      scope: 'ALL',
    });
    expect(
      parseUnsubscribeLink(new URLSearchParams({ token: TOKEN, scope: 'MARKETING' }))?.scope,
    ).toBe('MARKETING');
  });

  it('treats a missing or unknown scope as the narrower MARKETING link', () => {
    expect(parseUnsubscribeLink(new URLSearchParams({ token: TOKEN }))?.scope).toBe('MARKETING');
    expect(parseUnsubscribeLink(new URLSearchParams({ token: TOKEN, scope: 'x' }))?.scope).toBe(
      'MARKETING',
    );
  });

  it('rejects a missing or malformed token (nothing is sent)', () => {
    expect(parseUnsubscribeLink(new URLSearchParams({ scope: 'ALL' }))).toBeNull();
    expect(parseUnsubscribeLink(new URLSearchParams({ token: 'short' }))).toBeNull();
    expect(parseUnsubscribeLink(new URLSearchParams({ token: `${'A'.repeat(42)}=` }))).toBeNull();
  });

  it('offers marketing-only or everything for a marketing link, only everything otherwise', () => {
    expect(unsubscribeScopeChoices('MARKETING')).toEqual(['MARKETING', 'ALL']);
    expect(unsubscribeScopeChoices('ALL')).toEqual(['ALL']);
  });

  it('drops only the token from the URL', () => {
    expect(
      hrefWithoutToken(`https://shop.test/vi/unsubscribe?token=${TOKEN}&scope=MARKETING#x`),
    ).toBe('/vi/unsubscribe?scope=MARKETING#x');
    expect(hrefWithoutToken(`https://shop.test/en/unsubscribe?token=${TOKEN}`)).toBe(
      '/en/unsubscribe',
    );
  });

  it('takes the token from the URL once and keeps it only in memory', () => {
    const memory = createUnsubscribeMemory();
    const replaceUrl = vi.fn();
    const href = `https://shop.test/vi/unsubscribe?token=${TOKEN}&scope=MARKETING`;
    expect(memory.take(href, replaceUrl)).toEqual({
      kind: 'link',
      link: { token: TOKEN, scope: 'MARKETING' },
    });
    expect(replaceUrl).toHaveBeenCalledWith('/vi/unsubscribe?scope=MARKETING');
    // Language switch: the same page again, the token already gone from the URL.
    expect(memory.take('https://shop.test/en/unsubscribe?scope=MARKETING', replaceUrl)).toEqual({
      kind: 'link',
      link: { token: TOKEN, scope: 'MARKETING' },
    });
    expect(replaceUrl).toHaveBeenCalledTimes(1);
  });

  it('keeps only the outcome after success, nothing after a rejected token', () => {
    const memory = createUnsubscribeMemory();
    memory.take(`https://shop.test/vi/unsubscribe?token=${TOKEN}&scope=ALL`, () => undefined);
    memory.done('ALL');
    const after = memory.take('https://shop.test/en/unsubscribe?scope=ALL', () => undefined);
    expect(after).toEqual({ kind: 'done', scope: 'ALL' });
    expect(JSON.stringify(after)).not.toContain(TOKEN);

    memory.forget();
    expect(memory.take('https://shop.test/vi/unsubscribe', () => undefined)).toBeNull();
  });

  it('strips a malformed token from the URL and remembers nothing', () => {
    const memory = createUnsubscribeMemory();
    const replaceUrl = vi.fn();
    expect(memory.take('https://shop.test/vi/unsubscribe?token=short', replaceUrl)).toBeNull();
    expect(replaceUrl).toHaveBeenCalledWith('/vi/unsubscribe');
  });

  it('maps an unknown / rejected token to the invalid state and the rest to a retry', () => {
    expect(unsubscribeFailure(new ApiError(404, 'crm.error.unsubscribe-invalid'))).toBe('invalid');
    expect(unsubscribeFailure(new ApiError(422, 'common.error.validation'))).toBe('invalid');
    expect(unsubscribeFailure(new ApiError(429, 'common.error.rate-limited'))).toBe('failed');
    expect(unsubscribeFailure(new TypeError('network'))).toBe('failed');
  });
});

describe('notification list state', () => {
  it('appends an older page without duplicating ids', () => {
    const merged = appendNotifications(
      [notification(3), notification(2)],
      [notification(2), notification(1)],
    );
    expect(merged.map((n) => n.id)).toEqual([id(3), id(2), id(1)]);
  });

  it('replaces one notification with the server copy', () => {
    const read = notification(2, { readAt: '2026-11-26T11:00:00.000Z' });
    const list = replaceNotification([notification(3), notification(2)], read);
    expect(list[1]?.readAt).toBe('2026-11-26T11:00:00.000Z');
    expect(list[0]?.readAt).toBeNull();
  });

  it('marks all unread read and keeps an existing readAt', () => {
    const list = markAllRead(
      [notification(2), notification(1, { readAt: '2026-11-01T00:00:00.000Z' })],
      '2026-11-26T12:00:00.000Z',
    );
    expect(list.map((n) => n.readAt)).toEqual([
      '2026-11-26T12:00:00.000Z',
      '2026-11-01T00:00:00.000Z',
    ]);
  });

  it('caps the badge text and hides it at zero / unknown', () => {
    expect(unreadBadge(null)).toBeNull();
    expect(unreadBadge(0)).toBeNull();
    expect(unreadBadge(7)).toBe('7');
    expect(unreadBadge(99)).toBe('99');
    expect(unreadBadge(100)).toBe('99+');
  });
});

describe('unread store', () => {
  it('notifies subscribers on change only', () => {
    const store = createUnreadStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    expect(store.get()).toBeNull();
    store.set(1);
    store.set(1);
    expect(listener).toHaveBeenCalledTimes(1);
    store.set(0);
    expect(store.get()).toBe(0);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    store.set(5);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('startVisiblePolling', () => {
  function fakeVisibility(initial: boolean) {
    let visible = initial;
    const listeners = new Set<() => void>();
    return {
      source: {
        isVisible: () => visible,
        onChange: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      setVisible(next: boolean) {
        visible = next;
        for (const listener of listeners) listener();
      },
      listenerCount: () => listeners.size,
    };
  }

  it('polls while visible, pauses while hidden, refreshes at once when visible again', () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const visibility = fakeVisibility(true);
      const stop = startVisiblePolling({ run, intervalMs: 1000, visibility: visibility.source });
      expect(run).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2000);
      expect(run).toHaveBeenCalledTimes(3);

      visibility.setVisible(false);
      vi.advanceTimersByTime(5000);
      expect(run).toHaveBeenCalledTimes(3);

      visibility.setVisible(true);
      expect(run).toHaveBeenCalledTimes(4);
      vi.advanceTimersByTime(1000);
      expect(run).toHaveBeenCalledTimes(5);

      stop();
      vi.advanceTimersByTime(5000);
      expect(run).toHaveBeenCalledTimes(5);
      expect(visibility.listenerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not poll a tab that starts hidden', () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn();
      const visibility = fakeVisibility(false);
      const stop = startVisiblePolling({ run, intervalMs: 1000, visibility: visibility.source });
      vi.advanceTimersByTime(3000);
      expect(run).not.toHaveBeenCalled();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('vendor preferences', () => {
  const pref = VendorPreferenceSchema.parse({
    vendorId: id(9),
    vendorName: 'Shop',
    marketingOptIn: false,
    serviceOptOut: false,
    updatedAt: '2026-11-26T10:00:00.000Z',
  });

  it('shows both switches as "receive"', () => {
    expect(receives(pref, 'marketing')).toBe(false);
    expect(receives(pref, 'service')).toBe(true);
    expect(receives({ ...pref, serviceOptOut: true }, 'service')).toBe(false);
  });

  it('sends only the toggled field, service inverted to an opt-out', () => {
    expect(preferenceUpdate('marketing', true)).toEqual({ marketingOptIn: true });
    expect(preferenceUpdate('service', false)).toEqual({ serviceOptOut: true });
    expect(preferenceUpdate('service', true)).toEqual({ serviceOptOut: false });
  });

  it('replaces the updated shop only', () => {
    const other = { ...pref, vendorId: VendorPreferenceSchema.shape.vendorId.parse(id(8)) };
    const list = replacePreference([pref, other], { ...pref, marketingOptIn: true });
    expect(list.map((p) => p.marketingOptIn)).toEqual([true, false]);
  });
});
