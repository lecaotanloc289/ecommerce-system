'use client';

import * as React from 'react';
import type { LiveChatMessage, PublicLiveSessionDetail } from '@repo/core';
import { useLocale } from '../i18n/use-locale';
import {
  fetchLiveChat,
  fetchLiveSession,
  liveEventsUrl,
  sendLiveChatMessage,
  sendLiveReaction,
} from './api/live';
import {
  LIVE_EVENT_TYPES,
  canStream,
  changesLineup,
  initialLiveState,
  isTerminalEvent,
  needsRefetch,
  nextStepAfterProbe,
  parseLiveEventFrame,
  reconnectDelay,
  reduceLive,
  type LiveState,
  type SessionProbe,
} from './live-state';

/** `open` = stream connected; `reconnecting` = waiting / probing after a failure. */
export type LiveConnection = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface UseLiveEvents extends LiveState {
  connection: LiveConnection;
  /** Posts a chat message; throws (`ApiError`) when the API refuses it. */
  sendMessage: (text: string, clientMessageId: string) => Promise<void>;
  /** Sends a heart (fire-and-forget: a refused reaction is not worth an error). */
  sendReaction: () => void;
}

/**
 * Realtime state of a watch page, seeded with the RSC snapshot `initial`.
 *
 * Source: an `EventSource` on `GET /v1/live-sessions/:id/events` (browser API origin, so the
 * same-origin `/v1` proxy by default). Frames are `event: <type>` + `data: <LiveEvent json>`;
 * each is validated (`parseLiveEventFrame`) before it reaches the reducer. On every open the
 * session and the chat history are re-read over REST (no `Last-Event-ID` replay). On any stream
 * error the source is closed and, after `reconnectDelay(attempt)`, the session is probed over REST:
 * still SCHEDULED / LIVE → new stream; 404 or over → stop; probe failed → back off again. After
 * `session.ended` / `session.cancelled` the stream is closed for good (the server would 404).
 */
export function useLiveEvents(initial: PublicLiveSessionDetail): UseLiveEvents {
  const { locale } = useLocale();
  const sessionId = initial.id;
  const initialCanStream = canStream(initial.status);
  const [state, dispatch] = React.useReducer(reduceLive, initial, initialLiveState);
  const [connection, setConnection] = React.useState<LiveConnection>(
    initialCanStream ? 'connecting' : 'closed',
  );

  React.useEffect(() => {
    if (!initialCanStream) return;
    let disposed = false;
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    // Session reads can overlap (open + lifecycle events) and finish out of order; only the
    // newest one is applied. A read during which a line-up / pin event arrived may predate that
    // event (snapshots carry no revision), so it is followed by another read.
    let lastRequested = 0;
    let lastApplied = 0;
    let lineupChanges = 0;

    const refetchSession = async (): Promise<SessionProbe> => {
      const request = ++lastRequested;
      const changesAtStart = lineupChanges;
      try {
        const session = await fetchLiveSession(sessionId, locale);
        if (disposed) return { kind: 'error' };
        if (!session) {
          dispatch({ type: 'gone' });
          return { kind: 'not-found' };
        }
        if (request > lastApplied) {
          lastApplied = request;
          dispatch({ type: 'session', session });
          if (lineupChanges !== changesAtStart) void refetchSession();
        }
        return { kind: 'session', status: session.status };
      } catch {
        return { kind: 'error' };
      }
    };

    const refetchChat = async () => {
      try {
        const messages = await fetchLiveChat(sessionId);
        if (!disposed) dispatch({ type: 'history', messages });
      } catch {
        // Keep what is on screen; the next (re)connect reads it again.
      }
    };

    const closeSource = () => {
      source?.close();
      source = null;
    };

    const stop = () => {
      closeSource();
      setConnection('closed');
    };

    const scheduleProbe = () => {
      setConnection('reconnecting');
      timer = setTimeout(() => void probe(), reconnectDelay(attempt++));
    };

    const probe = async () => {
      const result = await refetchSession();
      if (disposed) return;
      const step = nextStepAfterProbe(result);
      if (step === 'connect') connect();
      else if (step === 'stop') stop();
      else scheduleProbe();
    };

    const onFrame = (type: string) => (message: MessageEvent<string>) => {
      const event = parseLiveEventFrame(type, message.data, sessionId);
      if (!event) return;
      if (changesLineup(event)) lineupChanges++;
      dispatch({ type: 'event', event });
      if (isTerminalEvent(event)) stop();
      if (needsRefetch(event)) void refetchSession();
    };

    function connect() {
      const es = new EventSource(liveEventsUrl(sessionId));
      source = es;
      es.onopen = () => {
        attempt = 0;
        setConnection('open');
        void refetchSession();
        void refetchChat();
      };
      for (const type of LIVE_EVENT_TYPES) es.addEventListener(type, onFrame(type));
      // A dropped stream (the browser would retry on its own schedule) and a refused one (404 /
      // 429 — EventSource hides the status) both go through our backoff + REST probe.
      es.onerror = () => {
        if (source !== es) return;
        closeSource();
        scheduleProbe();
      };
    }

    connect();
    return () => {
      disposed = true;
      clearTimeout(timer);
      closeSource();
    };
  }, [sessionId, locale, initialCanStream]);

  const sendMessage = React.useCallback(
    async (text: string, clientMessageId: string) => {
      const message: LiveChatMessage = await sendLiveChatMessage(
        sessionId,
        clientMessageId,
        text.trim(),
      );
      dispatch({ type: 'own-message', message });
    },
    [sessionId],
  );

  const sendReaction = React.useCallback(() => {
    dispatch({ type: 'own-reaction' });
    sendLiveReaction(sessionId, 'HEART').catch(() => {
      // Rate-limited or the live just ended: the next state refresh shows the real state.
    });
  }, [sessionId]);

  return { ...state, connection, sendMessage, sendReaction };
}
