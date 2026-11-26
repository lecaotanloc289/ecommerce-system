import { useEffect, useRef, useState } from 'react';
import { LiveEventSchema, type LiveChatMessage, type LiveEvent } from '@repo/core';
import { env } from '@/env';

/** Messages kept in the studio's chat panel (the API keeps ~200, history returns ≤ 100). */
export const CHAT_HISTORY_LIMIT = 100;

/** Adds a message once (SSE and the history refetch can both deliver it), oldest first. */
export function appendChatMessage(
  messages: readonly LiveChatMessage[],
  message: LiveChatMessage,
): LiveChatMessage[] {
  if (messages.some((existing) => existing.id === message.id)) return [...messages];
  return [...messages, message].slice(-CHAT_HISTORY_LIMIT);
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

/**
 * Subscribes to the public SSE stream `GET /v1/live-sessions/:id/events` while `isEnabled`
 * (SCHEDULED / LIVE only — the API answers 404 otherwise). `onOpen` runs on every (re)connect:
 * the stream has no replay, so callers refetch state over REST then. `EventSource` reconnects by
 * itself; a 404 (session over) closes it for good.
 */
export function useLiveEvents(
  sessionId: string,
  isEnabled: boolean,
  handlers: { onEvent: (event: LiveEvent) => void; onOpen: () => void },
): LiveStreamStatus {
  const [status, setStatus] = useState<LiveStreamStatus>('connecting');
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });

  useEffect(() => {
    if (!isEnabled || typeof EventSource === 'undefined') return;
    const source = new EventSource(`${env.apiUrl}/v1/live-sessions/${sessionId}/events`);
    const onMessage = (message: MessageEvent) => {
      const event = parseLiveEvent(message.data);
      if (event) handlersRef.current.onEvent(event);
    };
    for (const type of EVENT_TYPES) source.addEventListener(type, onMessage);
    source.onopen = () => {
      setStatus('open');
      handlersRef.current.onOpen();
    };
    source.onerror = () => {
      setStatus(source.readyState === EventSource.CLOSED ? 'closed' : 'reconnecting');
    };
    return () => {
      for (const type of EVENT_TYPES) source.removeEventListener(type, onMessage);
      source.close();
    };
  }, [sessionId, isEnabled]);

  return isEnabled ? status : 'closed';
}
