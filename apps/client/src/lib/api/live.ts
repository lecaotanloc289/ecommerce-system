import {
  LiveChatMessageSchema,
  PublicLiveSessionDetailSchema,
  type CatalogLocale,
  type LiveChatMessage,
  type PublicLiveSessionDetail,
  type ReactionKind,
} from '@repo/core';
import { browserApi } from './browser';
import { browserApiOrigin } from './config';
import { ApiError, errorCodeOf, errorParamsOf, parseResult } from './errors';

/**
 * Browser-side live-shopping calls (watch page). Reads are public; chat and reactions need a
 * signed-in user (the SDK client adds the Bearer token). Chat text is plain text — callers render
 * it as text, never as HTML.
 */

/** SSE stream URL — same origin helper as every browser call (the `/v1` proxy by default). */
export function liveEventsUrl(sessionId: string, origin: string = browserApiOrigin()): string {
  return `${origin}/v1/live-sessions/${encodeURIComponent(sessionId)}/events`;
}

/** The session in `locale`; null when it is gone (404: cancelled, shop suspended, unknown). */
export async function fetchLiveSession(
  sessionId: string,
  locale: CatalogLocale,
): Promise<PublicLiveSessionDetail | null> {
  const result = await browserApi().GET('/v1/live-sessions/{id}', {
    params: { path: { id: sessionId }, query: { locale } },
  });
  if (result.response.status === 404) return null;
  return parseResult(result, PublicLiveSessionDetailSchema);
}

/** Last chat messages, oldest first. */
export async function fetchLiveChat(sessionId: string): Promise<LiveChatMessage[]> {
  return parseResult(
    await browserApi().GET('/v1/live-sessions/{id}/messages', {
      params: { path: { id: sessionId } },
    }),
    LiveChatMessageSchema.array(),
  );
}

/**
 * Sends one chat message. `clientMessageId` (a ULID) is fixed per message the user typed and also
 * used as the `Idempotency-Key`, so a retry replays it instead of posting it twice.
 */
export async function sendLiveChatMessage(
  sessionId: string,
  clientMessageId: string,
  text: string,
): Promise<LiveChatMessage> {
  return parseResult(
    await browserApi().POST('/v1/live-sessions/{id}/messages', {
      params: { path: { id: sessionId } },
      body: { clientMessageId, text },
      headers: { 'Idempotency-Key': clientMessageId },
    }),
    LiveChatMessageSchema,
  );
}

/** Sends one reaction (202); throws `ApiError` on any other status. */
export async function sendLiveReaction(sessionId: string, kind: ReactionKind): Promise<void> {
  const result = await browserApi().POST('/v1/live-sessions/{id}/reactions', {
    params: { path: { id: sessionId } },
    body: { kind },
  });
  if (!result.response.ok) {
    throw new ApiError(
      result.response.status,
      errorCodeOf(result.error),
      errorParamsOf(result.error),
    );
  }
}
