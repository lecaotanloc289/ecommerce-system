import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { appRoutes } from '@/router/routes';
import { json, makeUser, VENDOR_ID } from './fixtures';
import { stubApi } from './vendor/fake-api';

const id = (n: number): string => `01JC${String(n).padStart(22, '0')}`;
const LIVE = id(100);
const ENDED = id(101);
const LIST = 'GET /v1/platform/live-sessions';
const TERMINATE = `POST /v1/platform/live-sessions/${LIVE}/terminate`;

function liveSession(overrides: Record<string, unknown>) {
  return {
    id: LIVE,
    vendorId: VENDOR_ID,
    title: 'Flash sale',
    status: 'LIVE',
    scheduledAt: null,
    startedAt: '2026-11-26T10:00:00.000Z',
    endedAt: null,
    endReason: null,
    peakViewers: 40,
    playback: null,
    products: [],
    isProvisioned: true,
    isEncoderConnected: true,
    endNote: null,
    createdAt: '2026-11-26T09:00:00.000Z',
    ...overrides,
  };
}

const TERMINATED = liveSession({
  status: 'ENDED',
  endedAt: '2026-11-26T10:30:00.000Z',
  endReason: 'TERMINATED',
  endNote: 'Counterfeit goods',
});

function renderAt(path: string) {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={createMemoryRouter(appRoutes, { initialEntries: [path] })} />
    </QueryClientProvider>,
  );
}

const signInAs = (roles: Role[]) =>
  authStore.setState({ status: 'authenticated', accessToken: 'token', user: makeUser(roles) });
const ui = () => userEvent.setup({ pointerEventsCheck: 0 });

beforeEach(() => useLocaleStore.setState({ locale: 'en' }));
afterEach(() => vi.unstubAllGlobals());

describe('/platform/live', () => {
  it('lists every vendor session and offers terminate only on LIVE ones (staff too)', async () => {
    signInAs(['PLATFORM_STAFF']);
    const fake = stubApi({
      [LIST]: () =>
        json([
          liveSession({}),
          liveSession({ id: ENDED, title: 'Old show', status: 'ENDED', endReason: 'VENDOR' }),
        ]),
    });
    renderAt('/platform/live');

    expect(await screen.findByRole('button', { name: 'Terminate Flash sale' })).toBeTruthy();
    expect(screen.getByText('Old show')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Terminate Old show' })).toBeNull();
    expect(screen.getByText('Ended by the shop')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Live' })).toBeTruthy();

    await ui().selectOptions(screen.getByLabelText('Status'), 'LIVE');
    await waitFor(() =>
      expect(
        fake.find(LIST).some((r) => new URL(r.url).searchParams.get('status') === 'LIVE'),
      ).toBe(true),
    );
  });

  it('terminates with a reason of at least 3 characters', async () => {
    signInAs(['PLATFORM_ADMIN']);
    let terminated = false;
    const fake = stubApi({
      [LIST]: () => json([terminated ? TERMINATED : liveSession({})]),
      [TERMINATE]: () => {
        terminated = true;
        return json(TERMINATED);
      },
    });
    renderAt('/platform/live');
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Terminate Flash sale' }));
    const dialog = await screen.findByRole('dialog', { name: 'Terminate this live' });

    await user.type(within(dialog).getByLabelText('Reason'), 'ab');
    await user.click(within(dialog).getByRole('button', { name: 'Terminate' }));
    expect(within(dialog).getByText('The reason needs at least 3 characters.')).toBeTruthy();
    expect(fake.find(TERMINATE)).toHaveLength(0);

    await user.type(within(dialog).getByLabelText('Reason'), 'c — counterfeit goods');
    await user.click(within(dialog).getByRole('button', { name: 'Terminate' }));

    expect(await screen.findByText('Counterfeit goods')).toBeTruthy();
    expect(screen.getByText('Terminated by the platform')).toBeTruthy();
    const [call] = fake.find(TERMINATE);
    expect(await call?.json()).toEqual({ reason: 'abc — counterfeit goods' });
    expect(call?.headers.get('Idempotency-Key')).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it('shows the server refusal inside the dialog', async () => {
    signInAs(['PLATFORM_ADMIN']);
    stubApi({
      [LIST]: () => json([liveSession({})]),
      [TERMINATE]: () => json({ errorCode: 'live.error.invalid-transition', params: {} }, 409),
    });
    renderAt('/platform/live');
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Terminate Flash sale' }));
    const dialog = await screen.findByRole('dialog', { name: 'Terminate this live' });
    await user.type(within(dialog).getByLabelText('Reason'), 'Policy breach');
    await user.click(within(dialog).getByRole('button', { name: 'Terminate' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
  });

  it('is not part of the vendor portal', async () => {
    signInAs(['VENDOR_OWNER']);
    stubApi({});
    renderAt('/platform/live');
    await waitFor(() => expect(screen.queryByRole('button', { name: /Terminate/ })).toBeNull());
  });
});
