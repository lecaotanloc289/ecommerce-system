import { describe, expect, it } from 'vitest';
import {
  LiveChatMessageSchema,
  LiveEventSchema,
  PublicLiveSessionDetailSchema,
  type LiveChatMessage,
  type LiveEvent,
  type PublicLiveSessionDetail,
} from '@repo/core';
import { liveEventsUrl } from '../src/lib/api/live';
import {
  LIVE_EVENT_TYPES,
  MAX_MESSAGES,
  RECONNECT_MAX_MS,
  canStream,
  changesLineup,
  compareMessageIds,
  initialLiveState,
  isTerminalEvent,
  needsRefetch,
  nextStepAfterProbe,
  parseLiveEventFrame,
  reconnectDelay,
  reduceLive,
  type LiveAction,
  type LiveState,
} from '../src/lib/live-state';

const id = (n: number): string => `01J${String(n).padStart(23, '0')}`;
const SESSION = id(1);
const OTHER_SESSION = id(2);
const VENDOR = id(3);
const P1 = id(11);
const P2 = id(12);
const P3 = id(13);
const NOW = '2026-11-26T10:00:00.000Z';

function session(overrides: Record<string, unknown> = {}): PublicLiveSessionDetail {
  return PublicLiveSessionDetailSchema.parse({
    id: SESSION,
    vendorId: VENDOR,
    title: 'Flash sale',
    status: 'LIVE',
    scheduledAt: null,
    startedAt: NOW,
    endedAt: null,
    endReason: null,
    peakViewers: 0,
    playback: null,
    products: [
      { productId: P2, position: 1, pinnedAt: null },
      { productId: P1, position: 0, pinnedAt: NOW },
    ],
    vendor: { id: VENDOR, slug: 'shop', displayName: 'Shop', logoUrl: null },
    productSummaries: [],
    ...overrides,
  });
}

function msg(entryId: string, text = 'hi'): LiveChatMessage {
  return LiveChatMessageSchema.parse({
    id: entryId,
    sessionId: SESSION,
    userId: id(20),
    displayName: 'An',
    text,
    sentAt: NOW,
  });
}

const event = (input: Record<string, unknown>): LiveEvent => LiveEventSchema.parse(input);
const apply = (state: LiveState, ...actions: LiveAction[]): LiveState =>
  actions.reduce(reduceLive, state);
const on = (state: LiveState, input: Record<string, unknown>): LiveState =>
  reduceLive(state, { type: 'event', event: event(input) });

describe('initialLiveState', () => {
  it('orders the line-up by position and takes the pinned product', () => {
    const state = initialLiveState(session());
    expect(state.products.map((p) => p.productId)).toEqual([P1, P2]);
    expect(state.pinnedProductId).toBe(P1);
    expect(state.viewers).toBeNull();
    expect(state.messages).toEqual([]);
  });

  it('has no pin once the session is over', () => {
    expect(initialLiveState(session({ status: 'ENDED' })).pinnedProductId).toBeNull();
  });
});

describe('reduceLive — events', () => {
  const live = initialLiveState(session());

  it('appends chat messages in id order, deduplicated, capped', () => {
    let state = on(live, { type: 'chat.message', message: msg('1700000000002-0') });
    state = on(state, { type: 'chat.message', message: msg('1700000000001-5') });
    state = on(state, { type: 'chat.message', message: msg('1700000000002-0') });
    expect(state.messages.map((m) => m.id)).toEqual(['1700000000001-5', '1700000000002-0']);

    for (let i = 0; i < MAX_MESSAGES + 5; i++) {
      state = on(state, { type: 'chat.message', message: msg(`1700000001000-${i}`) });
    }
    expect(state.messages).toHaveLength(MAX_MESSAGES);
    expect(state.messages.at(-1)?.id).toBe(`1700000001000-${MAX_MESSAGES + 4}`);
  });

  it('removes a deleted message', () => {
    const state = on(on(live, { type: 'chat.message', message: msg('1-0') }), {
      type: 'chat.deleted',
      sessionId: SESSION,
      messageId: '1-0',
    });
    expect(state.messages).toEqual([]);
  });

  it('tracks viewers, pins and unpins', () => {
    let state = on(live, { type: 'viewers.updated', sessionId: SESSION, count: 42 });
    expect(state.viewers).toBe(42);
    state = on(state, { type: 'product.pinned', sessionId: SESSION, productId: P2, pinnedAt: NOW });
    expect(state.pinnedProductId).toBe(P2);
    expect(state.products.find((p) => p.productId === P1)?.pinnedAt).toBeNull();
    // Unpinning another product is a no-op.
    expect(on(state, { type: 'product.unpinned', sessionId: SESSION, productId: P1 })).toBe(state);
    state = on(state, { type: 'product.unpinned', sessionId: SESSION, productId: P2 });
    expect(state.pinnedProductId).toBeNull();
  });

  it('replaces the line-up on products.updated (position order, latest pin)', () => {
    const state = on(live, {
      type: 'products.updated',
      sessionId: SESSION,
      products: [
        { productId: P3, position: 1, pinnedAt: '2026-11-26T10:05:00.000Z' },
        { productId: P2, position: 0, pinnedAt: '2026-11-26T10:01:00.000Z' },
      ],
    });
    expect(state.products.map((p) => p.productId)).toEqual([P2, P3]);
    expect(state.pinnedProductId).toBe(P3);
  });

  it('counts a reaction burst as a new animation', () => {
    const state = on(live, {
      type: 'reaction.burst',
      sessionId: SESSION,
      counts: { HEART: 3, LIKE: 2 },
    });
    expect(state.burst).toEqual({ seq: 1, count: 5 });
    expect(reduceLive(state, { type: 'own-reaction' }).burst).toEqual({ seq: 2, count: 1 });
  });

  it('goes live from SCHEDULED, ends and cancels', () => {
    const scheduled = initialLiveState(session({ status: 'SCHEDULED', startedAt: null }));
    expect(on(scheduled, { type: 'session.live', sessionId: SESSION, startedAt: NOW }).status).toBe(
      'LIVE',
    );
    const ended = on(on(live, { type: 'viewers.updated', sessionId: SESSION, count: 3 }), {
      type: 'session.ended',
      sessionId: SESSION,
      endedAt: NOW,
      endReason: 'VENDOR',
    });
    expect(ended).toMatchObject({ status: 'ENDED', pinnedProductId: null, viewers: null });
    // A late session.live can't revive an ended session.
    expect(on(ended, { type: 'session.live', sessionId: SESSION, startedAt: NOW }).status).toBe(
      'ENDED',
    );
    expect(on(live, { type: 'session.cancelled', sessionId: SESSION }).status).toBe('CANCELLED');
  });

  it('ignores vendor-side lifecycle signals', () => {
    expect(on(live, { type: 'encoder.status', sessionId: SESSION, isConnected: false })).toBe(live);
    expect(on(live, { type: 'session.provisioned', sessionId: SESSION })).toBe(live);
    expect(on(live, { type: 'recording.ready', sessionId: SESSION })).toBe(live);
  });
});

describe('reduceLive — REST resync', () => {
  it('takes a refetched session (title, line-up, status)', () => {
    const next = session({
      title: 'Renamed',
      products: [{ productId: P3, position: 0, pinnedAt: null }],
    });
    const state = reduceLive(initialLiveState(session()), { type: 'session', session: next });
    expect(state.session.title).toBe('Renamed');
    expect(state.products.map((p) => p.productId)).toEqual([P3]);
    expect(state.pinnedProductId).toBeNull();
  });

  it('never revives a session that already ended from a stale snapshot', () => {
    const ended = apply(initialLiveState(session()), {
      type: 'event',
      event: event({
        type: 'session.ended',
        sessionId: SESSION,
        endedAt: NOW,
        endReason: 'VENDOR',
      }),
    });
    const state = reduceLive(ended, { type: 'session', session: session() });
    expect(state.status).toBe('ENDED');
    expect(state.pinnedProductId).toBeNull();
  });

  it('history replaces its window but keeps newer stream messages', () => {
    const state = apply(
      initialLiveState(session()),
      { type: 'event', event: event({ type: 'chat.message', message: msg('5-0', 'deleted') }) },
      { type: 'event', event: event({ type: 'chat.message', message: msg('9-0', 'newer') }) },
      { type: 'history', messages: [msg('4-0'), msg('6-0')] },
    );
    expect(state.messages.map((m) => m.id)).toEqual(['4-0', '6-0', '9-0']);
  });

  it('own messages show at once and the SSE echo is not doubled', () => {
    const state = apply(
      initialLiveState(session()),
      { type: 'own-message', message: msg('7-0') },
      { type: 'event', event: event({ type: 'chat.message', message: msg('7-0') }) },
    );
    expect(state.messages).toHaveLength(1);
  });

  it('gone (404) ends a running session', () => {
    expect(reduceLive(initialLiveState(session()), { type: 'gone' }).status).toBe('ENDED');
  });
});

describe('parseLiveEventFrame', () => {
  const viewers = { type: 'viewers.updated', sessionId: SESSION, count: 2 };

  it('returns the event of a well-formed frame', () => {
    expect(parseLiveEventFrame('viewers.updated', JSON.stringify(viewers), SESSION)).toEqual(
      viewers,
    );
    const chat = { type: 'chat.message', message: msg('1-0') };
    expect(parseLiveEventFrame('chat.message', JSON.stringify(chat), SESSION)).toEqual(chat);
  });

  it('drops malformed, mismatched and foreign frames', () => {
    expect(parseLiveEventFrame('viewers.updated', '{not json', SESSION)).toBeNull();
    expect(parseLiveEventFrame('viewers.updated', '{"type":"nope"}', SESSION)).toBeNull();
    expect(parseLiveEventFrame('chat.deleted', JSON.stringify(viewers), SESSION)).toBeNull();
    expect(parseLiveEventFrame('viewers.updated', JSON.stringify(viewers), OTHER_SESSION)).toBe(
      null,
    );
    const foreignChat = {
      type: 'chat.message',
      message: { ...msg('1-0'), sessionId: OTHER_SESSION },
    };
    expect(parseLiveEventFrame('chat.message', JSON.stringify(foreignChat), SESSION)).toBeNull();
  });

  it('lists every event type as a frame name', () => {
    expect(new Set(LIVE_EVENT_TYPES)).toEqual(
      new Set(LiveEventSchema.options.map((o) => o.shape.type.value)),
    );
  });
});

describe('event classification', () => {
  it('refetches on line-up / lifecycle changes, stops on terminal events', () => {
    const ended = event({
      type: 'session.ended',
      sessionId: SESSION,
      endedAt: NOW,
      endReason: 'VENDOR',
    });
    expect(needsRefetch(ended)).toBe(true);
    expect(isTerminalEvent(ended)).toBe(true);
    const updated = event({ type: 'products.updated', sessionId: SESSION, products: [] });
    expect(needsRefetch(updated)).toBe(true);
    expect(isTerminalEvent(updated)).toBe(false);
    expect(needsRefetch(event({ type: 'viewers.updated', sessionId: SESSION, count: 1 }))).toBe(
      false,
    );
  });

  it('flags line-up / pin events (a REST snapshot read meanwhile is re-read)', () => {
    expect(
      changesLineup(event({ type: 'products.updated', sessionId: SESSION, products: [] })),
    ).toBe(true);
    expect(
      changesLineup(
        event({ type: 'product.pinned', sessionId: SESSION, productId: P1, pinnedAt: NOW }),
      ),
    ).toBe(true);
    expect(
      changesLineup(event({ type: 'product.unpinned', sessionId: SESSION, productId: P1 })),
    ).toBe(true);
    expect(changesLineup(event({ type: 'viewers.updated', sessionId: SESSION, count: 1 }))).toBe(
      false,
    );
  });

  it('only SCHEDULED / LIVE sessions stream', () => {
    expect(canStream('SCHEDULED')).toBe(true);
    expect(canStream('LIVE')).toBe(true);
    expect(canStream('ENDED')).toBe(false);
    expect(canStream('CANCELLED')).toBe(false);
  });

  it('orders Redis stream ids numerically', () => {
    expect(compareMessageIds('9-0', '10-0')).toBeLessThan(0);
    expect(compareMessageIds('10-2', '10-10')).toBeLessThan(0);
    expect(compareMessageIds('10-1', '10-1')).toBe(0);
  });
});

describe('reconnect policy', () => {
  it('backs off exponentially with equal jitter, capped at 30 s', () => {
    expect(reconnectDelay(0, () => 0)).toBe(500);
    expect(reconnectDelay(0, () => 1)).toBe(1_000);
    expect(reconnectDelay(3, () => 0)).toBe(4_000);
    expect(reconnectDelay(3, () => 1)).toBe(8_000);
    expect(reconnectDelay(20, () => 1)).toBe(RECONNECT_MAX_MS);
    expect(reconnectDelay(1_000, () => 0)).toBe(RECONNECT_MAX_MS / 2);
  });

  it('reconnects only while the session can stream; stops on 404', () => {
    expect(nextStepAfterProbe({ kind: 'session', status: 'LIVE' })).toBe('connect');
    expect(nextStepAfterProbe({ kind: 'session', status: 'SCHEDULED' })).toBe('connect');
    expect(nextStepAfterProbe({ kind: 'session', status: 'ENDED' })).toBe('stop');
    expect(nextStepAfterProbe({ kind: 'not-found' })).toBe('stop');
    expect(nextStepAfterProbe({ kind: 'error' })).toBe('retry');
  });

  it('builds the SSE URL on the browser API origin', () => {
    expect(liveEventsUrl(SESSION, '')).toBe(`/v1/live-sessions/${SESSION}/events`);
    expect(liveEventsUrl(SESSION, 'http://localhost:4101')).toBe(
      `http://localhost:4101/v1/live-sessions/${SESSION}/events`,
    );
  });
});
