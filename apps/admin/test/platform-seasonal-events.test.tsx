import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEASONAL_EVENT_IDS, SEASONAL_EVENT_MAX_CATEGORIES, type Role } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { appRoutes } from '@/router/routes';
import { json, makeUser } from './fixtures';

type Handler = (request: Request) => Response | Promise<Response>;

const id = (n: number): string => `01JC${String(n).padStart(22, '0')}`;
const GIFTS = id(11);
const DECOR = id(12);
const LANTERNS = id(13);

const category = (categoryId: string, name: string, children: object[] = []) => ({
  id: categoryId,
  parentId: null,
  sortOrder: 0,
  name,
  slug: name.toLowerCase(),
  children,
});
const TREE = {
  items: [category(GIFTS, 'Gifts', [category(LANTERNS, 'Lanterns')]), category(DECOR, 'Decor')],
};

/** Every calendar event on its defaults, with `overrides` applied. */
function settings(overrides: Record<string, { isEnabled: boolean; categoryIds: string[] }> = {}) {
  return {
    items: SEASONAL_EVENT_IDS.map((eventId) => {
      const stored = overrides[eventId];
      return stored
        ? { eventId, ...stored, updatedAt: '2026-11-20T03:00:00.000Z' }
        : { eventId, isEnabled: true, categoryIds: [], updatedAt: null };
    }),
  };
}

/** Fake `fetch` routing by `METHOD /path`; records every call. */
function fakeApi(routes: Record<string, Handler>) {
  const calls: Request[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      calls.push(request);
      const route = `${request.method} ${new URL(request.url).pathname}`;
      const handler = routes[route];
      if (handler) return Promise.resolve(handler(request));
      if (request.method === 'GET') return Promise.resolve(json({ items: [], nextCursor: null }));
      throw new Error(`unexpected ${route}`);
    }),
  );
  const sent = (route: string) =>
    calls.filter((r) => `${r.method} ${new URL(r.url).pathname}` === route);
  return { sent };
}

function renderAt(path: string) {
  const router = createMemoryRouter(appRoutes, { initialEntries: [path] });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

function signInAs(roles: Role[]) {
  authStore.setState({ status: 'authenticated', accessToken: 'token', user: makeUser(roles) });
}

const ui = () => userEvent.setup({ pointerEventsCheck: 0 });
const row = (name: string) => {
  const found = screen.getByRole('cell', { name }).closest('tr');
  if (!found) throw new Error(`no row for ${name}`);
  return within(found);
};

beforeEach(() => {
  // Radix Checkbox / Switch measure their bubble input with ResizeObserver, which jsdom lacks.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  useLocaleStore.setState({ locale: 'en' });
});

afterEach(() => {
  authStore.setState({ status: 'anonymous', accessToken: null, user: null });
  vi.unstubAllGlobals();
});

describe('platform seasonal events page', () => {
  it('is hidden from PLATFORM_STAFF: no sidebar link, route redirects to the dashboard', async () => {
    signInAs(['PLATFORM_STAFF']);
    const api = fakeApi({});
    const router = renderAt('/platform/seasonal-events');
    await waitFor(() => expect(router.state.location.pathname).toBe('/platform'));
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).queryByRole('link', { name: 'Seasonal events' })).toBeNull();
    expect(api.sent('GET /v1/platform/seasonal-events')).toHaveLength(0);
  });

  it('lists every event with its status and featured categories', async () => {
    signInAs(['PLATFORM_ADMIN']);
    fakeApi({
      'GET /v1/platform/seasonal-events': () =>
        json(
          settings({
            christmas: { isEnabled: true, categoryIds: [DECOR, GIFTS] },
            halloween: { isEnabled: false, categoryIds: [] },
          }),
        ),
      'GET /v1/categories': () => json(TREE),
    });
    renderAt('/platform/seasonal-events');

    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).getByRole('link', { name: 'Seasonal events' })).toBeTruthy();
    const table = await screen.findByRole('table', { name: 'Seasonal events' });
    expect(within(table).getAllByRole('row')).toHaveLength(SEASONAL_EVENT_IDS.length + 1);
    // Featured categories in the stored order, not the tree order.
    expect(row('Christmas').getByText('Decor, Gifts')).toBeTruthy();
    expect(row('Christmas').getByText('On')).toBeTruthy();
    expect(row('Halloween').getByText('Off')).toBeTruthy();
    expect(row('Halloween').getByText('None — top-rated products are shown')).toBeTruthy();
  });

  it('saves the switch and the categories in the order they were selected', async () => {
    signInAs(['PLATFORM_ADMIN']);
    let stored = settings({ 'mid-autumn': { isEnabled: true, categoryIds: [DECOR] } });
    const api = fakeApi({
      'GET /v1/platform/seasonal-events': () => json(stored),
      'GET /v1/categories': () => json(TREE),
      'PUT /v1/platform/seasonal-events/mid-autumn': async (request) => {
        const body = (await request.clone().json()) as {
          isEnabled: boolean;
          categoryIds: string[];
        };
        stored = settings({ 'mid-autumn': body });
        return json({ eventId: 'mid-autumn', ...body, updatedAt: '2026-11-26T03:00:00.000Z' });
      },
    });
    renderAt('/platform/seasonal-events');
    const user = ui();

    await screen.findByRole('table', { name: 'Seasonal events' });
    await user.click(screen.getByRole('button', { name: 'Edit Mid-Autumn Festival' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByRole('switch', { name: 'Run this event' }).getAttribute('data-state')).toBe(
      'checked',
    );
    expect(dialog.getByRole('checkbox', { name: 'Decor' }).getAttribute('data-state')).toBe(
      'checked',
    );
    expect(dialog.getByText('Order: Decor')).toBeTruthy();

    await user.click(dialog.getByRole('checkbox', { name: 'Lanterns' }));
    await user.click(dialog.getByRole('checkbox', { name: 'Gifts' }));
    await user.click(dialog.getByRole('checkbox', { name: 'Decor' })); // untick
    await user.click(dialog.getByRole('switch', { name: 'Run this event' }));
    expect(dialog.getByText('Order: Lanterns → Gifts')).toBeTruthy();
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    const route = 'PUT /v1/platform/seasonal-events/mid-autumn';
    await waitFor(() => expect(api.sent(route)).toHaveLength(1));
    const put = api.sent(route)[0];
    if (!put) throw new Error('PUT was not sent');
    expect(JSON.parse(await put.text())).toEqual({
      isEnabled: false,
      categoryIds: [LANTERNS, GIFTS],
    });
    expect(put.headers.get('Idempotency-Key')).toMatch(/^[0-9A-Z]{26}$/);

    // The dialog closes and the list is read again.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(row('Mid-Autumn Festival').getByText('Off')).toBeTruthy());
    expect(row('Mid-Autumn Festival').getByText('Lanterns, Gifts')).toBeTruthy();
  });

  it('caps the selection and keeps the dialog open with the translated server error', async () => {
    signInAs(['PLATFORM_ADMIN']);
    const many = Array.from({ length: SEASONAL_EVENT_MAX_CATEGORIES + 1 }, (_, i) =>
      category(id(100 + i), `Category ${i + 1}`),
    );
    const full = many.slice(0, SEASONAL_EVENT_MAX_CATEGORIES).map((c) => c.id);
    const api = fakeApi({
      'GET /v1/platform/seasonal-events': () =>
        json(settings({ christmas: { isEnabled: true, categoryIds: full } })),
      'GET /v1/categories': () => json({ items: many }),
      'PUT /v1/platform/seasonal-events/christmas': () =>
        json({ errorCode: 'common.error.forbidden', params: {} }, 403),
    });
    renderAt('/platform/seasonal-events');
    const user = ui();

    await screen.findByRole('table', { name: 'Seasonal events' });
    await user.click(screen.getByRole('button', { name: 'Edit Christmas' }));
    const dialog = within(await screen.findByRole('dialog'));
    const extra = dialog.getByRole('checkbox', {
      name: `Category ${SEASONAL_EVENT_MAX_CATEGORIES + 1}`,
    });
    expect(extra.hasAttribute('disabled')).toBe(true);
    // Unticking one frees a slot.
    await user.click(dialog.getByRole('checkbox', { name: 'Category 1' }));
    expect(extra.hasAttribute('disabled')).toBe(false);

    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await dialog.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(api.sent('PUT /v1/platform/seasonal-events/christmas')).toHaveLength(1);
  });
});
