import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '@repo/i18n';
import { authStore } from '@/auth/session';
import { NotificationBell } from '@/components/layout/notification-bell';
import { useLocaleStore } from '@/i18n/use-locale';
import { formatRemaining, SlaDeadline } from '@/pages/vendor/sla-deadline';
import { json, makeUser } from '../fixtures';
import { stubApi } from './fake-api';

const t = createTranslator('en');
const MIN = 60_000;

beforeEach(() => {
  useLocaleStore.setState({ locale: 'en' });
  authStore.setState({
    status: 'authenticated',
    accessToken: 'token',
    user: makeUser(['VENDOR_OWNER']),
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('formatRemaining', () => {
  it.each([
    [30 * 1000, '1m'],
    [59 * MIN, '59m'],
    [61 * MIN, '1h 1m'],
    [47 * 60 * MIN + 59 * MIN, '1d 23h'],
    [3 * 24 * 60 * MIN, '3d 0h'],
  ])('%i ms → %s', (ms, text) => {
    expect(formatRemaining(ms, t)).toBe(text);
  });
});

describe('<SlaDeadline>', () => {
  it('counts down to the accept deadline, and says overdue once it passed', () => {
    const now = new Date('2026-11-30T00:00:00.000Z').getTime();
    vi.useFakeTimers({ now, toFake: ['Date'] });
    const { rerender } = render(
      <SlaDeadline deadline={{ kind: 'ACCEPT', dueAt: new Date(now + 90 * MIN).toISOString() }} />,
    );
    expect(screen.getByText('Accept within 1h 30m')).toBeTruthy();
    rerender(<SlaDeadline deadline={{ kind: 'SHIP', dueAt: new Date(now - MIN).toISOString() }} />);
    expect(screen.getByText('Overdue')).toBeTruthy();
    rerender(<SlaDeadline deadline={null} />);
    expect(screen.queryByText(/within|Overdue/)).toBeNull();
  });
});

describe('<NotificationBell>', () => {
  it('shows the vendor unread count, lists vendor notifications, marks one read', async () => {
    const notification = {
      id: '01JC0000000000000000000NT1',
      type: 'ORDER',
      audience: 'VENDOR',
      vendorId: '01JC0000000000000000000VD1',
      title: 'New order #000000O1',
      body: 'A paid order of ₫125,000 is waiting.',
      linkPath: '/vendor/orders/01JC0000000000000000000SO1',
      data: { event: 'NEW_ORDER' },
      readAt: null,
      createdAt: '2026-11-30T01:00:00.000Z',
    };
    const fake = stubApi({
      'GET /v1/me/notifications/unread-count': () => json({ count: 3 }),
      'GET /v1/me/notifications': () => json({ items: [notification], nextCursor: null }),
      [`POST /v1/me/notifications/${notification.id}/read`]: () =>
        json({ ...notification, readAt: '2026-11-30T02:00:00.000Z' }),
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <NotificationBell />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const bell = await screen.findByRole('button', { name: '3 unread notifications' });
    expect(new URL(fake.find('GET /v1/me/notifications/unread-count')[0]?.url ?? '').search).toBe(
      '?audience=VENDOR',
    );
    await userEvent.click(bell);
    await userEvent.click(await screen.findByText('New order #000000O1'));
    await waitFor(() =>
      expect(fake.find(`POST /v1/me/notifications/${notification.id}/read`)).toHaveLength(1),
    );
    const listUrl = new URL(fake.find('GET /v1/me/notifications')[0]?.url ?? '');
    expect(listUrl.searchParams.get('audience')).toBe('VENDOR');
  });
});
