import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveChatMessageSchema, type LiveChatMessage } from '@repo/core';
import { authStore } from '@/auth/session';
import { useLocaleStore } from '@/i18n/use-locale';
import {
  appendChatMessage,
  CHAT_HISTORY_LIMIT,
  mergeChatHistory,
  parseLiveEvent,
  removeChatMessage,
} from '@/pages/vendor/live-events';
import { scheduledAtFromInput } from '@/pages/vendor/live-page';
import { appRoutes } from '@/router/routes';
import { json, makeUser, VENDOR_ID } from '../fixtures';
import { stubApi } from './fake-api';

const id = (n: number): string => `01JC${String(n).padStart(22, '0')}`;
const SESSION = id(100);
const PRODUCT_A = id(201);
const PRODUCT_B = id(202);
const PRODUCT_OLD = id(203);
const VIEWER = id(301);
const STREAM_KEY = 'sk-secret-123';

function liveSession(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION,
    vendorId: VENDOR_ID,
    title: 'Friday flash sale',
    status: 'SCHEDULED',
    scheduledAt: '2026-11-28T12:00:00.000Z',
    startedAt: null,
    endedAt: null,
    endReason: null,
    peakViewers: 0,
    playback: null,
    products: [
      { productId: PRODUCT_A, position: 0, pinnedAt: null },
      { productId: PRODUCT_B, position: 1, pinnedAt: null },
    ],
    isProvisioned: true,
    isEncoderConnected: false,
    endNote: null,
    createdAt: '2026-11-26T03:00:00.000Z',
    ...overrides,
  };
}

const product = (productId: string, name: string, status = 'ACTIVE') => ({
  id: productId,
  status,
  blockedReason: null,
  name,
  basePrice: { amount: 100000, currency: 'VND' },
  primaryImageUrl: null,
  variantCount: 1,
  stockOnHand: 5,
  updatedAt: '2026-11-20T03:00:00.000Z',
});
const CATALOG = {
  items: [
    product(PRODUCT_A, 'Desk lamp'),
    product(PRODUCT_B, 'Kettle'),
    product(PRODUCT_OLD, 'Old mug', 'ARCHIVED'),
  ],
  nextCursor: null,
};

const message = (n: number, text: string, userId = VIEWER): LiveChatMessage =>
  LiveChatMessageSchema.parse({
    id: `${1764100000000 + n}-0`,
    sessionId: SESSION,
    userId,
    displayName: 'Minh',
    text,
    sentAt: new Date(1764100000000 + n).toISOString(),
  });

const DETAIL = `GET /v1/vendor/live-sessions/${SESSION}`;
const PRODUCTS = 'GET /v1/vendor/products';
const CHAT = `GET /v1/live-sessions/${SESSION}/messages`;

function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(appRoutes, { initialEntries: [path] });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { router, client };
}

const inputValue = (element: HTMLElement): string =>
  element instanceof HTMLInputElement ? element.value : '';
const ui = () => userEvent.setup({ pointerEventsCheck: 0 });
const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

beforeEach(() => {
  useLocaleStore.setState({ locale: 'en' });
  authStore.setState({
    status: 'authenticated',
    accessToken: 'token',
    user: makeUser(['VENDOR_STAFF']),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('live helpers', () => {
  it('appends a chat message once and keeps the newest ones', () => {
    const first = message(1, 'hi');
    expect(appendChatMessage([first], first)).toEqual([first]);
    const many = Array.from({ length: CHAT_HISTORY_LIMIT }, (_, n) => message(n + 10, `m${n}`));
    const next = appendChatMessage(many, message(999, 'last'));
    expect(next).toHaveLength(CHAT_HISTORY_LIMIT);
    expect(next.at(-1)?.text).toBe('last');
    expect(next[0]?.text).toBe('m1');
    expect(removeChatMessage([first], first.id)).toEqual([]);
  });

  it('keeps messages pushed while the history was loading', () => {
    const [a, b, c] = [message(1, 'a'), message(2, 'b'), message(3, 'c')];
    expect(mergeChatHistory([a, b], [a, b, c])).toEqual([a, b, c]);
    expect(mergeChatHistory([a, b, c], [a])).toEqual([a, b, c]);
    expect(mergeChatHistory([], undefined)).toEqual([]);
  });

  it('parses SSE frames and drops malformed ones', () => {
    expect(
      parseLiveEvent(JSON.stringify({ type: 'viewers.updated', sessionId: SESSION, count: 3 })),
    ).toEqual({ type: 'viewers.updated', sessionId: SESSION, count: 3 });
    expect(parseLiveEvent('{nope')).toBeNull();
    expect(parseLiveEvent(JSON.stringify({ type: 'viewers.updated', count: -1 }))).toBeNull();
    expect(parseLiveEvent(42)).toBeNull();
  });

  it('turns the datetime-local value into an instant', () => {
    expect(scheduledAtFromInput('')).toBeNull();
    expect(scheduledAtFromInput('not a date')).toBeUndefined();
    expect(scheduledAtFromInput('2026-11-28T19:00')).toBe(
      new Date('2026-11-28T19:00').toISOString(),
    );
  });
});

describe('/vendor/live', () => {
  it('lists the sessions and links to the studio (staff see it too)', async () => {
    stubApi({
      'GET /v1/vendor/live-sessions': () =>
        json([liveSession(), liveSession({ id: id(101), title: 'Ended one', status: 'ENDED' })]),
    });
    renderAt('/vendor/live');

    const link = await screen.findByRole('link', { name: 'Open studio for Friday flash sale' });
    expect(link.getAttribute('href')).toBe(`/vendor/live/${SESSION}`);
    expect(screen.getByText('Ended one')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Live' })).toBeTruthy();
  });

  it('creates a session with an Idempotency-Key and opens its studio', async () => {
    const fake = stubApi({
      'GET /v1/vendor/live-sessions': () => json([]),
      [PRODUCTS]: () => json(CATALOG),
      'POST /v1/vendor/live-sessions': () => json(liveSession({ products: [] }), 201),
      [DETAIL]: () => json(liveSession({ products: [] })),
    });
    const { router } = renderAt('/vendor/live');
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'New live session' }));
    const dialog = await screen.findByRole('dialog');

    await user.click(within(dialog).getByRole('button', { name: 'Create session' }));
    expect(within(dialog).getByText('Enter a title of 3 to 120 characters.')).toBeTruthy();
    expect(fake.find('POST /v1/vendor/live-sessions')).toHaveLength(0);

    await user.type(within(dialog).getByLabelText('Title'), 'Friday flash sale');
    expect(within(dialog).queryByLabelText('Old mug')).toBeNull(); // only ACTIVE products
    await user.click(await within(dialog).findByLabelText('Kettle'));
    await user.click(within(dialog).getByLabelText('Desk lamp'));
    expect(within(dialog).getByText('Order: Kettle → Desk lamp')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'Create session' }));

    await waitFor(() => expect(router.state.location.pathname).toBe(`/vendor/live/${SESSION}`));
    const [post] = fake.find('POST /v1/vendor/live-sessions');
    expect(post?.headers.get('Idempotency-Key')).toMatch(ULID);
    expect(await post?.json()).toEqual({
      title: 'Friday flash sale',
      scheduledAt: null,
      productIds: [PRODUCT_B, PRODUCT_A],
    });
  });
});

describe('/vendor/live/:id studio', () => {
  it('blocks going live while the encoder is offline', async () => {
    stubApi({ [DETAIL]: () => json(liveSession()), [PRODUCTS]: () => json(CATALOG) });
    renderAt(`/vendor/live/${SESSION}`);

    const goLive = await screen.findByRole('button', { name: 'Go live' });
    expect(goLive.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('Encoder offline')).toBeTruthy();
    expect(screen.getByText(/Connect your encoder before going live/)).toBeTruthy();
  });

  it('shows "preparing" until the stream input is provisioned', async () => {
    stubApi({ [DETAIL]: () => json(liveSession({ isProvisioned: false })) });
    renderAt(`/vendor/live/${SESSION}`);
    expect(await screen.findByText(/Preparing the stream input/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Get stream credentials' })).toBeNull();
    // The disabled Go live button points at the text that says why.
    const goLive = screen.getByRole('button', { name: 'Go live' });
    expect(goLive.getAttribute('aria-describedby')).toBe('live-go-live-hint');
    expect(document.getElementById('live-go-live-hint')?.textContent).toMatch(/Preparing/);
  });

  it('goes live once the encoder is connected', async () => {
    const fake = stubApi({
      [DETAIL]: () => json(liveSession({ isEncoderConnected: true })),
      [`POST /v1/vendor/live-sessions/${SESSION}/go-live`]: () =>
        json(
          liveSession({
            status: 'LIVE',
            startedAt: '2026-11-28T12:01:00.000Z',
            isEncoderConnected: true,
          }),
        ),
    });
    renderAt(`/vendor/live/${SESSION}`);
    await ui().click(await screen.findByRole('button', { name: 'Go live' }));

    expect(await screen.findByRole('button', { name: 'End live' })).toBeTruthy();
    const [call] = fake.find(`POST /v1/vendor/live-sessions/${SESSION}/go-live`);
    expect(call?.headers.get('Idempotency-Key')).toMatch(ULID);
  });

  it('ends a live session after confirmation', async () => {
    const fake = stubApi({
      [DETAIL]: () => json(liveSession({ status: 'LIVE', isEncoderConnected: true })),
      [`POST /v1/vendor/live-sessions/${SESSION}/end`]: () =>
        json(
          liveSession({
            status: 'ENDED',
            endReason: 'VENDOR',
            endedAt: '2026-11-28T13:00:00.000Z',
          }),
        ),
    });
    renderAt(`/vendor/live/${SESSION}`);
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'End live' }));
    const dialog = await screen.findByRole('dialog', { name: 'End this live?' });
    await user.click(within(dialog).getByRole('button', { name: 'End live' }));

    expect(await screen.findByText('Ended by the shop')).toBeTruthy();
    expect(fake.find(`POST /v1/vendor/live-sessions/${SESSION}/end`)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Edit line-up' })).toBeNull();
  });

  it('cancels a scheduled session and shows a 409 from the server', async () => {
    stubApi({
      [DETAIL]: () => json(liveSession()),
      [`POST /v1/vendor/live-sessions/${SESSION}/cancel`]: () =>
        json({ errorCode: 'live.error.invalid-transition', params: {} }, 409),
    });
    renderAt(`/vendor/live/${SESSION}`);
    const user = ui();
    await user.click(await screen.findByRole('button', { name: 'Cancel session' }));
    const dialog = await screen.findByRole('dialog', { name: 'Cancel this session?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel session' }));
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
  });

  it('fetches the stream key on demand, masks it and drops it when hidden', async () => {
    const fake = stubApi({
      [DETAIL]: () => json(liveSession()),
      [`GET /v1/vendor/live-sessions/${SESSION}/ingest-credentials`]: () =>
        json({ rtmpsUrl: 'rtmps://live.example.com:443/live/', streamKey: STREAM_KEY }),
    });
    const { client } = renderAt(`/vendor/live/${SESSION}`);
    const user = ui();
    const route = `GET /v1/vendor/live-sessions/${SESSION}/ingest-credentials`;
    await screen.findByRole('button', { name: 'Get stream credentials' });
    expect(fake.find(route)).toHaveLength(0); // never fetched before the vendor asks

    await user.click(screen.getByRole('button', { name: 'Get stream credentials' }));
    const keyInput = await screen.findByLabelText('Stream key');
    expect(inputValue(screen.getByLabelText('Server URL (RTMPS)'))).toBe(
      'rtmps://live.example.com:443/live/',
    );
    expect(inputValue(keyInput)).not.toBe(STREAM_KEY);

    await user.click(screen.getByRole('button', { name: 'Show stream key' }));
    expect(inputValue(keyInput)).toBe(STREAM_KEY);
    await user.click(screen.getByRole('button', { name: 'Copy stream key' }));
    expect(await navigator.clipboard.readText()).toBe(STREAM_KEY);

    await user.click(screen.getByRole('button', { name: 'Hide credentials' }));
    expect(screen.queryByLabelText('Stream key')).toBeNull();
    await waitFor(() =>
      expect(
        JSON.stringify(
          client
            .getQueryCache()
            .getAll()
            .map((q) => q.state.data),
        ),
      ).not.toContain(STREAM_KEY),
    );
    expect(fake.find(route)).toHaveLength(1);
  });

  it('pins a product and replaces the line-up', async () => {
    const fake = stubApi({
      [DETAIL]: () => json(liveSession()),
      [PRODUCTS]: () => json(CATALOG),
      [`POST /v1/vendor/live-sessions/${SESSION}/products/${PRODUCT_B}/pin`]: () =>
        json(
          liveSession({
            products: [
              { productId: PRODUCT_A, position: 0, pinnedAt: null },
              { productId: PRODUCT_B, position: 1, pinnedAt: '2026-11-28T12:05:00.000Z' },
            ],
          }),
        ),
      [`PUT /v1/vendor/live-sessions/${SESSION}/products`]: () =>
        json(liveSession({ products: [{ productId: PRODUCT_B, position: 0, pinnedAt: null }] })),
    });
    renderAt(`/vendor/live/${SESSION}`);
    const user = ui();

    await user.click(await screen.findByRole('button', { name: 'Pin Kettle' }));
    expect(await screen.findByRole('button', { name: 'Unpin Kettle' })).toBeTruthy();
    expect(screen.getByText('Pinned')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Edit line-up' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit line-up' });
    await user.click(within(dialog).getByLabelText('Desk lamp')); // untick
    await user.click(within(dialog).getByRole('button', { name: 'Save line-up' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Pin Desk lamp' })).toBeNull());
    const [put] = fake.find(`PUT /v1/vendor/live-sessions/${SESSION}/products`);
    expect(await put?.json()).toEqual({ productIds: [PRODUCT_B] });
    expect(put?.headers.get('Idempotency-Key')).toMatch(ULID);
  });

  it('moderates the chat: delete a message, mute and unmute its author', async () => {
    const fake = stubApi({
      [DETAIL]: () => json(liveSession({ status: 'LIVE', isEncoderConnected: true })),
      [CHAT]: () => json([message(1, 'spam spam'), message(2, 'nice lamp', id(302))]),
      [`POST /v1/vendor/live-sessions/${SESSION}/messages/${message(1, '').id}/delete`]: () =>
        new Response(null, { status: 204 }),
      [`POST /v1/vendor/live-sessions/${SESSION}/mutes`]: () => new Response(null, { status: 204 }),
      [`POST /v1/vendor/live-sessions/${SESSION}/mutes/${VIEWER}/unmute`]: () =>
        new Response(null, { status: 204 }),
    });
    renderAt(`/vendor/live/${SESSION}`);
    const user = ui();
    const chat = await screen.findByRole('list', { name: 'Live chat' });
    expect(within(chat).getByText('spam spam')).toBeTruthy();

    const first = within(chat).getAllByRole('listitem')[0];
    if (!first) throw new Error('no message');
    await user.click(within(first).getByRole('button', { name: 'Mute Minh' }));
    await waitFor(() =>
      expect(fake.find(`POST /v1/vendor/live-sessions/${SESSION}/mutes`)).toHaveLength(1),
    );
    expect(await fake.find(`POST /v1/vendor/live-sessions/${SESSION}/mutes`)[0]?.json()).toEqual({
      userId: VIEWER,
    });
    await user.click(await within(first).findByRole('button', { name: 'Unmute Minh' }));
    await waitFor(() =>
      expect(
        fake.find(`POST /v1/vendor/live-sessions/${SESSION}/mutes/${VIEWER}/unmute`),
      ).toHaveLength(1),
    );

    await user.click(within(first).getByRole('button', { name: 'Delete message from Minh' }));
    await waitFor(() => expect(within(chat).queryByText('spam spam')).toBeNull());
    expect(within(chat).getByText('nice lamp')).toBeTruthy();
  });

  it('applies chat events pushed over SSE', async () => {
    const sources: FakeEventSource[] = [];
    class FakeEventSource extends EventTarget {
      static readonly CLOSED = 2;
      readyState = 1;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(readonly url: string) {
        super();
        sources.push(this);
      }
      close() {
        this.readyState = FakeEventSource.CLOSED;
      }
      emit(type: string, data: unknown) {
        this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);
    const fake = stubApi({
      [DETAIL]: () => json(liveSession({ status: 'LIVE', isEncoderConnected: true })),
      [CHAT]: () => json([message(1, 'hello')]),
    });
    renderAt(`/vendor/live/${SESSION}`);
    const chat = await screen.findByRole('list', { name: 'Live chat' });
    const source = sources.at(-1);
    if (!source) throw new Error('no EventSource');
    expect(source.url).toBe(`http://localhost:3001/v1/live-sessions/${SESSION}/events`);

    source.emit('chat.message', { type: 'chat.message', message: message(2, 'pushed') });
    expect(await within(chat).findByText('pushed')).toBeTruthy();
    source.emit('chat.deleted', {
      type: 'chat.deleted',
      sessionId: SESSION,
      messageId: message(1, '').id,
    });
    await waitFor(() => expect(within(chat).queryByText('hello')).toBeNull());
    source.emit('viewers.updated', { type: 'viewers.updated', sessionId: SESSION, count: 12 });
    expect(await screen.findByText('12 watching')).toBeTruthy();

    // A refused stream (429 / 5xx) closes for good: say so, refetch, re-open after a backoff.
    const detailCalls = fake.find(DETAIL).length;
    source.readyState = FakeEventSource.CLOSED;
    act(() => source.onerror?.());
    expect(await screen.findByText(/reconnecting/)).toBeTruthy();
    await waitFor(() => expect(fake.find(DETAIL).length).toBeGreaterThan(detailCalls));
    await waitFor(() => expect(sources).toHaveLength(2), { timeout: 4000 });
    act(() => sources[1]?.onopen?.());
    await waitFor(() => expect(screen.queryByText(/reconnecting/)).toBeNull());
  });
});
