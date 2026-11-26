import { useEffect, useRef, useState } from 'react';
import { LiveEventSchema, type LiveChatMessage, type LiveEvent } from '@repo/core';
import { env } from '@/env';

/** Messages kept in the studio's chat panel (the API keeps ~200, history returns ≤ 100). */
export const CHAT_HISTORY_LIMIT = 100;

/**
 * Adds a message once (SSE and the history refetch can both deliver it), oldest first; the same
 * array comes back when it is already there (no re-render).
 */
export function appendChatMessage(
  messages: LiveChatMessage[],
  message: LiveChatMessage,
): LiveChatMessage[] {
  if (messages.some((existing) => existing.id === message.id)) return messages;
  return [...messages, message].slice(-CHAT_HISTORY_LIMIT);
}

/**
 * A fresh history snapshot + messages SSE delivered while it was being fetched (newer than the
 * snapshot's last one), so a refetch never drops a just-pushed message.
 */
export function mergeChatHistory(
  history: LiveChatMessage[],
  cached: readonly LiveChatMessage[] | undefined,
): LiveChatMessage[] {
  const newest = history.at(-1)?.sentAt ?? '';
  const later = (cached ?? []).filter((message) => message.sentAt > newest);
  return later.reduce(appendChatMessage, history);
}

export function removeChatMessage(
  messages: readonly LiveChatMessage[],
  messageId: string,
): LiveChatMessage[] {
  return messages.filter((message) => message.id !== messageId);
}

/** Every `event:` name of the SSE stream (exhaustive over `LiveEvent['type']`). */
const EVENT_TYPES = Object.keys({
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
} satisfies Record<LiveEvent['type'], true>);

/** One SSE frame's `data` → a validated event, or `null` for anything malformed. */
export function parseLiveEvent(data: unknown): LiveEvent | null {
  if (typeof data !== 'string') return null;
  try {
    const json: unknown = JSON.parse(data);
    const parsed = LiveEventSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type LiveStreamStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

/** Backoff before re-opening a stream the browser gave up on (non-200: 429 caps, 5xx, 404). */
export const RECONNECT_DELAYS_MS = [2_000, 5_000, 15_000, 30_000] as const;

/**
 * Subscribes to the public SSE stream `GET /v1/live-sessions/:id/events` while `isEnabled`
 * (SCHEDULED / LIVE only — the API answers 404 otherwise). `onOpen` runs on every (re)connect:
 * the stream has no replay, so callers refetch state over REST then. `EventSource` retries a
 * dropped connection by itself but closes for good on a non-200 answer (429 over the stream caps,
 * a 5xx from the edge, 404 once the session is over); then `onClosed` runs (callers refetch the
 * session, which disables the hook once it is over) and the stream is re-opened with backoff.
 */
export function useLiveEvents(
  sessionId: string,
  isEnabled: boolean,
  handlers: { onEvent: (event: LiveEvent) => void; onOpen: () => void; onClosed: () => void },
): LiveStreamStatus {
  // Keyed by session, so another session's subscription starts from 'connecting'.
  const [state, setState] = useState<{ sessionId: string; status: LiveStreamStatus }>({
    sessionId,
    status: 'connecting',
  });
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    if (!isEnabled || typeof EventSource === 'undefined') return;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const setStatus = (status: LiveStreamStatus) => setState({ sessionId, status });
    const onMessage = (message: MessageEvent) => {
      const event = parseLiveEvent(message.data);
      if (event) handlersRef.current.onEvent(event);
    };
    const close = () => {
      if (!source) return;
      for (const type of EVENT_TYPES) source.removeEventListener(type, onMessage);
      source.close();
      source = null;
    };
    const connect = () => {
      const current = new EventSource(`${env.apiUrl}/v1/live-sessions/${sessionId}/events`);
      source = current;
      for (const type of EVENT_TYPES) current.addEventListener(type, onMessage);
      current.onopen = () => {
        failures = 0;
        setStatus('open');
        handlersRef.current.onOpen();
      };
      current.onerror = () => {
        setStatus('reconnecting');
        if (current.readyState !== EventSource.CLOSED) return; // the browser retries itself
        close();
        handlersRef.current.onClosed();
        const delay = RECONNECT_DELAYS_MS[Math.min(failures, RECONNECT_DELAYS_MS.length - 1)];
        failures += 1;
        retryTimer = setTimeout(connect, delay);
      };
    };
    connect();
    return () => {
      clearTimeout(retryTimer);
      close();
    };
  }, [sessionId, isEnabled]);

  if (!isEnabled) return 'closed';
  return state.sessionId === sessionId ? state.status : 'connecting';
}
