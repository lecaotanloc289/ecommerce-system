import {
  LiveEventSchema,
  SendLiveChatMessageSchema,
  type LiveChatMessage,
  type LiveEvent,
  type LiveSessionProduct,
  type LiveSessionStatus,
  type PublicLiveSessionDetail,
} from '@repo/core';

/**
 * Pure state of the live watch page (Vitest: `test/live-state.test.ts`). The hook in
 * `live-events.ts` feeds it from three sources: the RSC snapshot, REST refetches (session +
 * chat history) and the SSE stream `GET /v1/live-sessions/:id/events`. The stream has no
 * `Last-Event-ID` replay and events carry no revision, so every (re)connect refetches state over
 * REST, and events that change what the snapshot shows refetch the session (`needsRefetch`).
 */

/** Max chat length, read from the core request schema (undefined if core drops the bound). */
export const CHAT_MAX_LENGTH = SendLiveChatMessageSchema.shape.text.maxLength ?? undefined;

/** Messages kept on screen (the server keeps ~200 in `live:{id}:chat`). */
export const MAX_MESSAGES = 100;

/** Every SSE frame name (`event: <type>`); a Record so a new core event type fails to compile. */
const EVENT_TYPES: Record<LiveEvent['type'], true> = {
  'session.provisioned': true,
  'session.live': true,
  'session.ended': true,
  'session.cancelled': true,
  'encoder.status': true,
  'products.updated': true,
  'product.pinned': true,
  'product.unpinned': true,
  'chat.message': true,
  'chat.deleted': true,
  'reaction.burst': true,
  'viewers.updated': true,
  'recording.ready': true,
};
export const LIVE_EVENT_TYPES = Object.keys(EVENT_TYPES);

export interface ReactionBurst {
  /** Monotonic — a new value means a new burst to animate. */
  seq: number;
  count: number;
}

export interface LiveState {
  /** Latest REST snapshot: title, shop, playback, product cards. */
  session: PublicLiveSessionDetail;
  status: LiveSessionStatus;
  /** Line-up in `position` order. */
  products: LiveSessionProduct[];
  pinnedProductId: string | null;
  /** Oldest first. Plain text — render as text, never as HTML. */
  messages: LiveChatMessage[];
  /** Current viewers; null until the first `viewers.updated`. */
  viewers: number | null;
  burst: ReactionBurst;
}

export type LiveAction =
  | { type: 'event'; event: LiveEvent }
  /** REST refetch of the session. */
  | { type: 'session'; session: PublicLiveSessionDetail }
  /** REST refetch of the chat history (oldest first). */
  | { type: 'history'; messages: LiveChatMessage[] }
  /** The viewer's own message, as the API returned it (the SSE echo is deduplicated). */
  | { type: 'own-message'; message: LiveChatMessage }
  /** The viewer's own reaction, animated at once. */
  | { type: 'own-reaction' }
  /** The session is no longer visible (404): treat it as over. */
  | { type: 'gone' };

const isTerminal = (status: LiveSessionStatus): boolean =>
  status === 'ENDED' || status === 'CANCELLED';

/** Only SCHEDULED / LIVE sessions have an event stream (anything else → 404). */
export function canStream(status: LiveSessionStatus): boolean {
  return status === 'SCHEDULED' || status === 'LIVE';
}

const byPosition = (products: readonly LiveSessionProduct[]): LiveSessionProduct[] =>
  [...products].sort((a, b) => a.position - b.position);

/** The most recently pinned product of a line-up (the server keeps at most one pin). */
function pinnedOf(products: readonly LiveSessionProduct[]): string | null {
  let latest: LiveSessionProduct | null = null;
  for (const p of products) {
    if (
      p.pinnedAt !== null &&
      (latest === null || latest.pinnedAt === null || p.pinnedAt > latest.pinnedAt)
    ) {
      latest = p;
    }
  }
  return latest?.productId ?? null;
}

/** Orders chat ids (`<ms>-<seq>`, Redis Stream entry ids) numerically. */
export function compareMessageIds(a: string, b: string): number {
  const [aMs = 0, aSeq = 0] = a.split('-').map(Number);
  const [bMs = 0, bSeq = 0] = b.split('-').map(Number);
  return aMs - bMs || aSeq - bSeq;
}

function withMessage(messages: LiveChatMessage[], message: LiveChatMessage): LiveChatMessage[] {
  if (messages.some((m) => m.id === message.id)) return messages;
  return [...messages, message].sort((a, b) => compareMessageIds(a.id, b.id)).slice(-MAX_MESSAGES);
}

export function initialLiveState(session: PublicLiveSessionDetail): LiveState {
  return {
    session,
    status: session.status,
    products: byPosition(session.products),
    pinnedProductId: canStream(session.status) ? pinnedOf(session.products) : null,
    messages: [],
    viewers: null,
    burst: { seq: 0, count: 0 },
  };
}

function reduceEvent(state: LiveState, event: LiveEvent): LiveState {
  switch (event.type) {
    case 'chat.message':
      return { ...state, messages: withMessage(state.messages, event.message) };
    case 'chat.deleted':
      return { ...state, messages: state.messages.filter((m) => m.id !== event.messageId) };
    case 'viewers.updated':
      return { ...state, viewers: event.count };
    case 'product.pinned':
      return {
        ...state,
        pinnedProductId: event.productId,
        products: state.products.map((p) => ({
          ...p,
          pinnedAt: p.productId === event.productId ? event.pinnedAt : null,
        })),
      };
    case 'product.unpinned':
      return state.pinnedProductId === event.productId
        ? {
            ...state,
            pinnedProductId: null,
            products: state.products.map((p) => ({ ...p, pinnedAt: null })),
          }
        : state;
    case 'products.updated':
      return {
        ...state,
        products: byPosition(event.products),
        pinnedProductId: pinnedOf(event.products),
      };
    case 'reaction.burst': {
      const count = Object.values(event.counts).reduce((sum, n) => sum + n, 0);
      return count > 0 ? { ...state, burst: { seq: state.burst.seq + 1, count } } : state;
    }
    case 'session.live':
      return isTerminal(state.status) ? state : { ...state, status: 'LIVE' };
    case 'session.ended':
      return { ...state, status: 'ENDED', pinnedProductId: null, viewers: null };
    case 'session.cancelled':
      return { ...state, status: 'CANCELLED', pinnedProductId: null, viewers: null };
    // Vendor-side lifecycle signals: nothing to render on the storefront.
    case 'session.provisioned':
    case 'encoder.status':
    case 'recording.ready':
      return state;
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

export function reduceLive(state: LiveState, action: LiveAction): LiveState {
  switch (action.type) {
    case 'event':
      return reduceEvent(state, action.event);
    case 'session': {
      // A session never comes back from ENDED / CANCELLED: a stale snapshot can't revive it.
      const status = isTerminal(state.status) ? state.status : action.session.status;
      const products = byPosition(action.session.products);
      return {
        ...state,
        session: action.session,
        status,
        products,
        pinnedProductId: canStream(status) ? pinnedOf(products) : null,
        viewers: canStream(status) ? state.viewers : null,
      };
    }
    case 'history': {
      // The history is authoritative for its window (it drops messages deleted while we were
      // away); messages that arrived over SSE after it was read are kept.
      const last = action.messages.at(-1)?.id;
      const newer = last
        ? state.messages.filter((m) => compareMessageIds(m.id, last) > 0)
        : state.messages;
      const merged = newer.reduce(withMessage, action.messages.slice(-MAX_MESSAGES));
      return { ...state, messages: merged };
    }
    case 'own-message':
      return { ...state, messages: withMessage(state.messages, action.message) };
    case 'own-reaction':
      return { ...state, burst: { seq: state.burst.seq + 1, count: 1 } };
    case 'gone':
      return isTerminal(state.status)
        ? state
        : { ...state, status: 'ENDED', pinnedProductId: null, viewers: null };
  }
}

/**
 * The event of one SSE frame, or null when the frame is malformed, of another type than its
 * `event:` name, or about another session (never trust a frame blindly).
 */
export function parseLiveEventFrame(
  frameType: string,
  data: string,
  sessionId: string,
): LiveEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return null;
  }
  const parsed = LiveEventSchema.safeParse(json);
  if (!parsed.success || parsed.data.type !== frameType) return null;
  const event = parsed.data;
  const eventSessionId = event.type === 'chat.message' ? event.message.sessionId : event.sessionId;
  return eventSessionId === sessionId ? event : null;
}

/** Events after which the REST snapshot must be re-read (line-up, playback, end state). */
export function needsRefetch(event: LiveEvent): boolean {
  return (
    event.type === 'products.updated' ||
    event.type === 'session.live' ||
    event.type === 'session.ended' ||
    event.type === 'session.cancelled' ||
    event.type === 'recording.ready'
  );
}

/**
 * Events that change the line-up or the pin. A session snapshot read over REST while one of these
 * arrived may predate it (no revision to compare), so the hook reads the session again.
 */
export function changesLineup(event: LiveEvent): boolean {
  return (
    event.type === 'products.updated' ||
    event.type === 'product.pinned' ||
    event.type === 'product.unpinned'
  );
}

/** The server closes the stream after these; reconnecting would only get a 404. */
export function isTerminalEvent(event: LiveEvent): boolean {
  return event.type === 'session.ended' || event.type === 'session.cancelled';
}

// ---------------------------------------------------------------- reconnect policy

export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_MAX_MS = 30_000;

/**
 * Wait before reconnect attempt `attempt` (0-based): exponential from 1 s, capped at 30 s, with
 * "equal jitter" (half fixed, half random) so a server restart doesn't get every viewer back at
 * the same instant. `random` is injectable for tests.
 */
export function reconnectDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** Math.min(attempt, 16));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** What a REST read of the session said before reconnecting. */
export type SessionProbe =
  | { kind: 'session'; status: LiveSessionStatus }
  | { kind: 'not-found' }
  | { kind: 'error' };

/**
 * After the stream failed: the session is still SCHEDULED / LIVE → open a new stream; it is over
 * or gone (404) → stop for good; the read itself failed (network, 429, 5xx) → wait and probe
 * again. An `EventSource` hides the status of a refused stream, so the REST read is what tells a
 * 404 (session over) from a transient failure.
 */
export function nextStepAfterProbe(probe: SessionProbe): 'connect' | 'stop' | 'retry' {
  switch (probe.kind) {
    case 'session':
      return canStream(probe.status) ? 'connect' : 'stop';
    case 'not-found':
      return 'stop';
    case 'error':
      return 'retry';
  }
}
