import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZaloMessageEventSchema, type Role, type ZaloLoginState } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import { ZALO_LOGIN_MAX_TRANSIENT_FAILURES } from '@/pages/vendor/zalo-login';
import { appRoutes } from '@/router/routes';
import { json, makeUser } from '../fixtures';
import { EMPTY_PAGE, stubApi, type Handler } from './fake-api';

const id = (n: number): string => `01JC${String(n).padStart(22, '0')}`;
const LOGIN_1 = id(901);
const LOGIN_2 = id(902);
const QR = 'data:image/png;base64,iVBORw0KGgo=';
const PLACEHOLDERS = [
  'customerName',
  'orderCode',
  'shopName',
  'total',
  'itemList',
  'carrier',
  'trackingNumber',
];

const ACTIVE_ACCOUNT = {
  status: 'ACTIVE',
  displayName: 'Shop Lan',
  avatarUrl: null,
  lastLoginAt: '2026-11-20T03:00:00.000Z',
  lastSeenAt: '2026-11-26T03:00:00.000Z',
};

function templates(overrides: Record<string, object> = {}) {
  return {
    items: ZaloMessageEventSchema.options.map((event) => ({
      event,
      isEnabled: false,
      body: null,
      delayMinutes: 0,
      updatedAt: null,
      ...overrides[event],
    })),
    placeholders: PLACEHOLDERS,
  };
}

function message(n: number, extra: object = {}) {
  return {
    id: id(n),
    orderId: id(500 + n),
    subOrderId: id(600 + n),
    event: 'ORDER_SHIPPED',
    status: 'SENT',
    scheduledAt: '2026-11-25T03:00:00.000Z',
    sentAt: '2026-11-25T03:00:05.000Z',
    attempts: 1,
    skipReason: null,
    renderedBody: `Message ${n}`,
    createdAt: '2026-11-25T03:00:00.000Z',
    ...extra,
  };
}

function baseRoutes(extra: Record<string, Handler> = {}): Record<string, Handler> {
  return {
    'GET /v1/vendor/zalo/account': () => json({ account: null }),
    'GET /v1/vendor/zalo/templates': () => json(templates()),
    'GET /v1/vendor/zalo/messages': () => json(EMPTY_PAGE),
    'GET /v1/vendor/sub-orders': () => json(EMPTY_PAGE),
    ...extra,
  };
}

function renderAs(roles: Role[], path = '/vendor/zalo') {
  authStore.setState({ status: 'authenticated', accessToken: 'token', user: makeUser(roles) });
  const router = createMemoryRouter(appRoutes, { initialEntries: [path] });
  const view = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, ...view };
}

const ui = () => userEvent.setup({ pointerEventsCheck: 0 });

/** Login-state responses served in order; the last one repeats. */
function loginStates(states: (ZaloLoginState | 404)[]): Handler {
  let index = 0;
  return () => {
    const next = states[Math.min(index, states.length - 1)];
    index += 1;
    return next === 404 || next === undefined
      ? json({ errorCode: 'zalo.error.login-not-found', params: {} }, 404)
      : json(next);
  };
}

const realSetTimeout = globalThis.setTimeout;

/**
 * Advance the fake clock, then let fetches settle: reading a `Response` body takes real event-loop
 * turns (taken with the real `setTimeout`, captured before the clock is faked), and React Query notifies through a 0 ms timeout, which
 * the fake clock schedules 1 ms later when it is set from inside a tick.
 */
async function tick(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let turn = 0; turn < 5; turn += 1) {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
      await vi.advanceTimersByTimeAsync(1);
    }
  });
}

beforeEach(() => useLocaleStore.setState({ locale: 'en' }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  authStore.setState({ status: 'anonymous', accessToken: null, user: null });
});

describe('/vendor/zalo — account', () => {
  it('owner and staff both get the sidebar link', async () => {
    stubApi(baseRoutes());
    renderAs(['VENDOR_STAFF'], '/vendor');
    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).getByRole('link', { name: 'Zalo' })).toBeTruthy();
  });

  it('owner without an account sees the empty state and a Connect button', async () => {
    stubApi(baseRoutes());
    renderAs(['VENDOR_OWNER']);
    expect(await screen.findByText(/No Zalo account is connected/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Connect Zalo' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
  });

  it('shows the connected account and never renders fields the schema does not expose', async () => {
    stubApi(
      baseRoutes({
        // A drifting API leaking private fields must not reach the screen.
        'GET /v1/vendor/zalo/account': () =>
          json({
            account: { ...ACTIVE_ACCOUNT, zaloUid: 'uid-123456', credentials: 'secret-blob' },
          }),
      }),
    );
    renderAs(['VENDOR_OWNER']);
    expect(await screen.findByText('Shop Lan')).toBeTruthy();
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy();
    expect(document.body.textContent).not.toContain('uid-123456');
    expect(document.body.textContent).not.toContain('secret-blob');
  });

  it('an expired session asks to reconnect', async () => {
    stubApi(
      baseRoutes({
        'GET /v1/vendor/zalo/account': () =>
          json({ account: { ...ACTIVE_ACCOUNT, status: 'EXPIRED' } }),
      }),
    );
    renderAs(['VENDOR_OWNER']);
    expect(await screen.findByText('Session expired')).toBeTruthy();
    expect(screen.getByText(/Reconnect to resume sending/)).toBeTruthy();
  });

  it('staff can read the account but not connect or disconnect it', async () => {
    const api = stubApi(
      baseRoutes({ 'GET /v1/vendor/zalo/account': () => json({ account: ACTIVE_ACCOUNT }) }),
    );
    renderAs(['VENDOR_STAFF']);
    expect(await screen.findByText('Shop Lan')).toBeTruthy();
    expect(screen.getByText(/Only the shop owner can connect/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
    expect(api.find('POST /v1/vendor/zalo/login-requests')).toHaveLength(0);
  });

  it('disconnect asks for confirmation, sends an Idempotency-Key and reloads the account', async () => {
    let account: object | null = ACTIVE_ACCOUNT;
    const api = stubApi(
      baseRoutes({
        'GET /v1/vendor/zalo/account': () => json({ account }),
        'POST /v1/vendor/zalo/account/disconnect': () => {
          account = { ...ACTIVE_ACCOUNT, status: 'DISCONNECTED' };
          return json({ account });
        },
      }),
    );
    renderAs(['VENDOR_OWNER']);
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Disconnect' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText('Disconnect Zalo?')).toBeTruthy();
    await user.click(dialog.getByRole('button', { name: 'Disconnect' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const [post] = api.find('POST /v1/vendor/zalo/account/disconnect');
    expect(post?.headers.get('Idempotency-Key')).toMatch(/^[0-9A-Z]{26}$/);
    expect(await screen.findByRole('button', { name: 'Connect Zalo' })).toBeTruthy();
    expect(screen.getByText(/No Zalo account is connected/)).toBeTruthy();
  });
});

describe('/vendor/zalo — QR login polling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });

  async function openPage(routes: Record<string, Handler>) {
    const api = stubApi(baseRoutes(routes));
    const view = renderAs(['VENDOR_OWNER']);
    await tick();
    await tick();
    const polls = () => api.find(`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`).length;
    return { api, view, polls };
  }

  it('shows the QR image, follows the state about every second and stops on SUCCESS', async () => {
    let account: object | null = null;
    const { api, polls } = await openPage({
      'GET /v1/vendor/zalo/account': () => json({ account }),
      'POST /v1/vendor/zalo/login-requests': () => json({ loginId: LOGIN_1 }, 202),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`]: (() => {
        const next = loginStates([
          { state: 'PENDING' },
          { state: 'QR_READY', qrImage: QR },
          { state: 'SCANNED', displayName: 'Lan', avatarUrl: null },
          { state: 'SUCCESS', displayName: 'Lan' },
        ]);
        return (request: Request) => {
          const response = next(request);
          if (polls() >= 4) account = ACTIVE_ACCOUNT;
          return response;
        };
      })(),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    const [post] = api.find('POST /v1/vendor/zalo/login-requests');
    expect(post?.headers.get('Idempotency-Key')).toMatch(/^[0-9A-Z]{26}$/);
    expect(polls()).toBe(1);
    expect(screen.getByRole('status').textContent).toContain('Preparing the QR code');
    // No account yet: nothing to replace.
    expect(screen.queryByText(/replaces the current one/)).toBeNull();

    await tick(1000);
    expect(polls()).toBe(2);
    const qr = screen.getByRole('img', { name: 'QR code to sign in to Zalo' });
    expect(qr.getAttribute('src')).toBe(QR);

    await tick(1000);
    expect(polls()).toBe(3);
    expect(screen.getByText(/Lan scanned the code/)).toBeTruthy();

    await tick(1000);
    expect(polls()).toBe(4);
    await tick();
    // SUCCESS closes the panel and reloads the account.
    expect(screen.queryByRole('img', { name: 'QR code to sign in to Zalo' })).toBeNull();
    expect(screen.getByText('Shop Lan')).toBeTruthy();

    await tick(5000);
    expect(polls()).toBe(4);
  });

  it.each([
    [{ state: 'EXPIRED' } as const, 'The QR code expired'],
    [{ state: 'DECLINED' } as const, 'declined on the phone'],
    [{ state: 'FAILED', reason: 'already-linked' } as const, 'already connected to another shop'],
    [{ state: 'FAILED', reason: 'login-failed' } as const, 'The Zalo sign-in failed'],
  ])('stops on %o and offers a new QR code', async (final, text) => {
    let loginId = LOGIN_1;
    const { api, polls } = await openPage({
      'POST /v1/vendor/zalo/login-requests': () => json({ loginId }, 202),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`]: loginStates([
        { state: 'QR_READY', qrImage: QR },
        final,
      ]),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_2}`]: () => json({ state: 'PENDING' }),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    await tick(1000);
    expect(screen.getByText(new RegExp(text))).toBeTruthy();
    await tick(5000);
    expect(polls()).toBe(2);

    loginId = LOGIN_2;
    fireEvent.click(screen.getByRole('button', { name: 'Get a new QR code' }));
    await tick();
    const posts = api.find('POST /v1/vendor/zalo/login-requests');
    expect(posts).toHaveLength(2);
    // A new user action gets a new key.
    expect(posts[1]?.headers.get('Idempotency-Key')).not.toBe(
      posts[0]?.headers.get('Idempotency-Key'),
    );
    expect(api.find(`GET /v1/vendor/zalo/login-requests/${LOGIN_2}`)).toHaveLength(1);
    expect(screen.getByText(/Preparing the QR code/)).toBeTruthy();
  });

  it('Reconnect warns that the sign-in replaces the linked account', async () => {
    await openPage({
      'GET /v1/vendor/zalo/account': () => json({ account: ACTIVE_ACCOUNT }),
      'POST /v1/vendor/zalo/login-requests': () => json({ loginId: LOGIN_1 }, 202),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`]: () => json({ state: 'PENDING' }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await tick();
    expect(screen.getByText(/replaces the current one/)).toBeTruthy();
  });

  it('a 404 means the request expired: shows the error and stops polling', async () => {
    const { polls } = await openPage({
      'POST /v1/vendor/zalo/login-requests': () => json({ loginId: LOGIN_1 }, 202),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`]: loginStates([{ state: 'PENDING' }, 404]),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    await tick(1000);
    expect(screen.getByRole('alert').textContent).toContain('This Zalo login request has expired');
    await tick(5000);
    expect(polls()).toBe(2);
    expect(screen.getByRole('button', { name: 'Get a new QR code' })).toBeTruthy();
  });

  it('pauses while the tab is hidden and resumes when it is visible again', async () => {
    const { polls } = await openPage({
      'POST /v1/vendor/zalo/login-requests': () => json({ loginId: LOGIN_1 }, 202),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`]: () =>
        json({ state: 'QR_READY', qrImage: QR }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    expect(polls()).toBe(1);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(5000);
    expect(polls()).toBe(1);

    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(1000);
    expect(polls()).toBeGreaterThan(1);
    visibility.mockRestore();
  });

  it('stops polling on Cancel and when the page unmounts', async () => {
    const { view, polls } = await openPage({
      'POST /v1/vendor/zalo/login-requests': () => json({ loginId: LOGIN_1 }, 202),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`]: () => json({ state: 'PENDING' }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    await tick(2000);
    expect(polls()).toBe(3);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await tick(5000);
    expect(polls()).toBe(3);
    expect(screen.getByRole('button', { name: 'Connect Zalo' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    expect(polls()).toBe(4);
    view.unmount();
    await tick(5000);
    expect(polls()).toBe(4);
  });

  it('keeps polling through a transient failure but gives up after several in a row', async () => {
    let failing = true;
    const { polls } = await openPage({
      'POST /v1/vendor/zalo/login-requests': () => json({ loginId: LOGIN_1 }, 202),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`]: () =>
        failing
          ? json({ errorCode: 'common.error.internal', params: {} }, 503)
          : json({ state: 'QR_READY', qrImage: QR }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    await tick(1000);
    // One blip: still polling, no error shown yet; the next success resets the count.
    expect(polls()).toBe(2);
    expect(screen.queryByRole('alert')).toBeNull();
    failing = false;
    await tick(1000);
    expect(screen.getByRole('img', { name: 'QR code to sign in to Zalo' })).toBeTruthy();

    failing = true;
    await tick(10_000);
    expect(polls()).toBe(3 + ZALO_LOGIN_MAX_TRANSIENT_FAILURES);
    expect(screen.getByRole('alert').textContent).toContain('Something went wrong');
    expect(screen.getByRole('button', { name: 'Get a new QR code' })).toBeTruthy();
  });

  it('a late answer for a cancelled login does not close the new one', async () => {
    let answerFirst: (response: Response) => void = () => undefined;
    let loginId = LOGIN_1;
    const { api } = await openPage({
      'POST /v1/vendor/zalo/login-requests': () => json({ loginId }, 202),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_1}`]: () =>
        new Promise<Response>((resolve) => {
          answerFirst = resolve;
        }),
      [`GET /v1/vendor/zalo/login-requests/${LOGIN_2}`]: () =>
        json({ state: 'QR_READY', qrImage: QR }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    loginId = LOGIN_2;
    fireEvent.click(screen.getByRole('button', { name: 'Connect Zalo' }));
    await tick();
    expect(api.find(`GET /v1/vendor/zalo/login-requests/${LOGIN_2}`)).toHaveLength(1);

    answerFirst(json({ state: 'SUCCESS', displayName: 'Old' }));
    await tick(1000);
    expect(screen.getByRole('img', { name: 'QR code to sign in to Zalo' })).toBeTruthy();
    expect(api.find(`GET /v1/vendor/zalo/login-requests/${LOGIN_2}`)).toHaveLength(2);
  });
});

describe('/vendor/zalo — templates', () => {
  it('lists every event with its state, body and the care-message delay', async () => {
    stubApi(
      baseRoutes({
        'GET /v1/vendor/zalo/templates': () =>
          json(
            templates({
              ORDER_SHIPPED: {
                isEnabled: true,
                body: 'Hi {{customerName}}, {{orderCode}} is on its way',
                updatedAt: '2026-11-20T03:00:00.000Z',
              },
              AFTER_DELIVERY: {
                isEnabled: true,
                body: 'How was it?',
                delayMinutes: 1440,
                updatedAt: '2026-11-20T03:00:00.000Z',
              },
            }),
          ),
      }),
    );
    renderAs(['VENDOR_STAFF']);
    const table = await screen.findByRole('table', { name: 'Message templates' });
    expect(within(table).getAllByRole('row')).toHaveLength(
      ZaloMessageEventSchema.options.length + 1,
    );
    const shipped = within(within(table).getByText('Order shipped').closest('tr') ?? table);
    expect(shipped.getByText('On')).toBeTruthy();
    expect(shipped.getByText('Hi {{customerName}}, {{orderCode}} is on its way')).toBeTruthy();
    const care = within(
      within(table).getByText('Customer care after delivery').closest('tr') ?? table,
    );
    expect(care.getByText('1440 min after delivery')).toBeTruthy();
    const placed = within(within(table).getByText('Order placed').closest('tr') ?? table);
    expect(placed.getByText('Off')).toBeTruthy();
    expect(placed.getByText('Not written yet')).toBeTruthy();
  });

  it('only the care message has a delay field; unknown placeholders are caught before sending', async () => {
    const api = stubApi(baseRoutes());
    renderAs(['VENDOR_STAFF']);
    const user = ui();

    await user.click(await screen.findByRole('button', { name: 'Edit message: Order paid' }));
    let dialog = within(await screen.findByRole('dialog'));
    expect(dialog.queryByLabelText('Send after (minutes)')).toBeNull();
    await user.type(dialog.getByLabelText('Message'), 'Thanks {{{{nickname}}');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect(dialog.getByRole('alert').textContent).toBe('{{nickname}} is not a field you can use.');
    expect(api.find('PUT /v1/vendor/zalo/templates/ORDER_PAID')).toHaveLength(0);
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));

    await user.click(
      screen.getByRole('button', { name: 'Edit message: Customer care after delivery' }),
    );
    dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByLabelText('Send after (minutes)')).toBeTruthy();
  });

  it('saves the care message with the delay, inserted placeholders and an Idempotency-Key', async () => {
    let stored = templates();
    const api = stubApi(
      baseRoutes({
        'GET /v1/vendor/zalo/templates': () => json(stored),
        'PUT /v1/vendor/zalo/templates/AFTER_DELIVERY': async (request) => {
          const body = (await request.clone().json()) as {
            isEnabled: boolean;
            body: string;
            delayMinutes: number;
          };
          const saved = { event: 'AFTER_DELIVERY', ...body, updatedAt: '2026-11-26T03:00:00.000Z' };
          stored = templates({ AFTER_DELIVERY: saved });
          return json(saved);
        },
      }),
    );
    renderAs(['VENDOR_OWNER']);
    const user = ui();

    await user.click(
      await screen.findByRole('button', { name: 'Edit message: Customer care after delivery' }),
    );
    const dialog = within(await screen.findByRole('dialog'));
    await user.click(dialog.getByRole('switch', { name: 'Send this message' }));
    await user.type(dialog.getByLabelText('Message'), 'Hi ');
    await user.click(dialog.getByRole('button', { name: 'Insert Customer name' }));
    const delay = dialog.getByLabelText('Send after (minutes)');
    await user.clear(delay);
    for (const invalid of ['-5', '1e3', '1.5', '86401']) {
      await user.clear(delay);
      await user.type(delay, invalid);
      await user.click(dialog.getByRole('button', { name: 'Save' }));
      expect(dialog.getByText(/Enter whole minutes from 0 to/)).toBeTruthy();
    }
    expect(api.find('PUT /v1/vendor/zalo/templates/AFTER_DELIVERY')).toHaveLength(0);

    await user.clear(delay);
    await user.type(delay, '2880');
    await user.click(dialog.getByRole('button', { name: 'Save' }));

    const route = 'PUT /v1/vendor/zalo/templates/AFTER_DELIVERY';
    await waitFor(() => expect(api.find(route)).toHaveLength(1));
    const [put] = api.find(route);
    if (!put) throw new Error('PUT was not sent');
    expect(JSON.parse(await put.text())).toEqual({
      isEnabled: true,
      body: 'Hi {{customerName}}',
      delayMinutes: 2880,
    });
    expect(put.headers.get('Idempotency-Key')).toMatch(/^[0-9A-Z]{26}$/);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('2880 min after delivery')).toBeTruthy();
  });

  it('keeps the dialog open with the translated server error', async () => {
    stubApi(
      baseRoutes({
        'PUT /v1/vendor/zalo/templates/ORDER_PLACED': () =>
          json({ errorCode: 'zalo.error.unknown-placeholder', params: { placeholder: 'x' } }, 422),
      }),
    );
    renderAs(['VENDOR_OWNER']);
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Edit message: Order placed' }));
    const dialog = within(await screen.findByRole('dialog'));
    await user.type(dialog.getByLabelText('Message'), 'Thanks!');
    await user.click(dialog.getByRole('button', { name: 'Save' }));
    expect((await dialog.findByRole('alert')).textContent).toContain('doesn’t exist');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('/vendor/zalo — message log', () => {
  it('lists messages, filters by status and loads the next page', async () => {
    const api = stubApi(
      baseRoutes({
        'GET /v1/vendor/zalo/messages': (request) => {
          const query = new URL(request.url).searchParams;
          if (query.get('status') === 'SKIPPED') {
            return json({
              items: [
                message(3, {
                  status: 'SKIPPED',
                  sentAt: null,
                  renderedBody: null,
                  skipReason: 'invalid-phone',
                }),
              ],
              nextCursor: null,
            });
          }
          if (query.get('cursor') === id(1)) return json({ items: [message(2)], nextCursor: null });
          return json({ items: [message(1)], nextCursor: id(1) });
        },
      }),
    );
    renderAs(['VENDOR_STAFF']);
    const user = ui();

    expect(await screen.findByText('Message 1')).toBeTruthy();
    // Labelled with the code the customer saw in the message, linked to the shop's sub-order.
    expect(screen.getByRole('link', { name: `#${id(501).slice(-8)}` }).getAttribute('href')).toBe(
      `/vendor/orders/${id(601)}`,
    );
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Message 2')).toBeTruthy();
    const [secondPage] = api
      .find('GET /v1/vendor/zalo/messages')
      .filter((r) => new URL(r.url).searchParams.get('cursor') === id(1));
    expect(secondPage).toBeTruthy();

    await user.selectOptions(screen.getByLabelText('Status'), 'SKIPPED');
    expect(await screen.findByText('Invalid phone number')).toBeTruthy();
    expect(screen.queryByText('Message 1')).toBeNull();
    const filtered = api
      .find('GET /v1/vendor/zalo/messages')
      .filter((r) => new URL(r.url).searchParams.get('status') === 'SKIPPED');
    expect(filtered).toHaveLength(1);
  });

  it('shows the empty state', async () => {
    stubApi(baseRoutes());
    renderAs(['VENDOR_OWNER']);
    expect(await screen.findByText('No messages yet.')).toBeTruthy();
  });
});
