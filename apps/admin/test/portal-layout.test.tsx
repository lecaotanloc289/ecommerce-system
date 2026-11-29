import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { appRoutes } from '@/router/routes';
import { json, makeUser } from './fixtures';

// The users page chunk resolves only when the test says so: a slow network for one lazy page.
const chunk = vi.hoisted(() => {
  let release: () => void = () => undefined;
  const loaded = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { loaded, release: () => release() };
});

vi.mock('@/pages/platform/users-page', async () => {
  await chunk.loaded;
  return { UsersPage: () => <h1>Users page</h1> };
});

beforeEach(() => {
  useLocaleStore.setState({ locale: 'en' });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(json({ items: [], nextCursor: null }))),
  );
});

afterEach(() => {
  authStore.setState({ status: 'anonymous', accessToken: null, user: null });
  vi.unstubAllGlobals();
});

describe('portal layout', () => {
  it('shows the loading state, sidebar kept, while a page chunk loads after a link click', async () => {
    authStore.setState({
      status: 'authenticated',
      accessToken: 'token',
      user: makeUser(['PLATFORM_ADMIN']),
    });
    const router = createMemoryRouter(appRoutes, { initialEntries: ['/platform'] });
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    expect(await screen.findByRole('heading', { name: 'Platform console' })).toBeTruthy();

    // Router navigations run in a transition: without a fresh Suspense boundary per route React
    // would keep showing the dashboard until the chunk arrives, with no sign that anything happens.
    await userEvent.setup().click(within(nav).getByRole('link', { name: 'Users' }));
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Loading page…');
    expect(screen.queryByRole('heading', { name: 'Platform console' })).toBeNull();
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBe(nav);

    chunk.release();
    expect(await screen.findByRole('heading', { name: 'Users page' })).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    expect(router.state.location.pathname).toBe('/platform/users');
  });
});
