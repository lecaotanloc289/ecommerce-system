import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LiveChatMessageSchema, type LiveChatMessage } from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import { Button, toast } from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { StatusPill } from '@/components/status-badge';
import { useLocale } from '@/i18n/use-locale';
import { toApiError, unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';
import {
  CHAT_HISTORY_LIMIT,
  mergeChatHistory,
  removeChatMessage,
  type LiveStreamStatus,
} from './live-events';

export const chatKey = (sessionId: string) => ['vendor', 'live', sessionId, 'chat'] as const;

/** Throws the API error of a 204 route (`unwrap` needs a body). */
async function expectNoContent(request: Promise<{ error?: unknown; response: Response }>) {
  const { error, response } = await request;
  if (!response.ok) throw toApiError(response.status, error);
}

/**
 * Chat moderation of an open (SCHEDULED / LIVE) own session: history over REST, new messages
 * and deletions pushed by the studio's SSE subscription into the same query (`chatKey`).
 * Mutes are write-only on the API (no list endpoint), so "Muted" reflects this page visit.
 */
export function LiveChatPanel({
  sessionId,
  streamStatus,
}: {
  sessionId: string;
  streamStatus: LiveStreamStatus;
}) {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const [mutedIds, setMutedIds] = useState<ReadonlySet<string>>(new Set());

  const query = useQuery({
    queryKey: chatKey(sessionId),
    queryFn: () =>
      unwrap(
        api.GET('/v1/live-sessions/{id}/messages', {
          params: { path: { id: sessionId }, query: { limit: CHAT_HISTORY_LIMIT } },
        }),
      ).then((data) =>
        mergeChatHistory(
          LiveChatMessageSchema.array().parse(data),
          queryClient.getQueryData<LiveChatMessage[]>(chatKey(sessionId)),
        ),
      ),
  });

  const remove = useApiMutation(
    (message: LiveChatMessage, headers) =>
      expectNoContent(
        api.POST('/v1/vendor/live-sessions/{id}/messages/{messageId}/delete', {
          params: { path: { id: sessionId, messageId: message.id } },
          headers: { ...headers },
        }),
      ),
    {
      onSuccess: (_data, message) => {
        queryClient.setQueryData<LiveChatMessage[]>(chatKey(sessionId), (current) =>
          current ? removeChatMessage(current, message.id) : current,
        );
        toast.success(t('admin.live.chat.deleted'));
      },
    },
  );

  const mute = useApiMutation(
    (message: LiveChatMessage, headers) =>
      expectNoContent(
        api.POST('/v1/vendor/live-sessions/{id}/mutes', {
          params: { path: { id: sessionId } },
          body: { userId: message.userId },
          headers: { ...headers },
        }),
      ),
    {
      onSuccess: (_data, message) => {
        setMutedIds((current) => new Set(current).add(message.userId));
        toast.success(t('admin.live.chat.muted', { name: message.displayName }));
      },
    },
  );

  const unmute = useApiMutation(
    (message: LiveChatMessage, headers) =>
      expectNoContent(
        api.POST('/v1/vendor/live-sessions/{id}/mutes/{userId}/unmute', {
          params: { path: { id: sessionId, userId: message.userId } },
          headers: { ...headers },
        }),
      ),
    {
      onSuccess: (_data, message) => {
        setMutedIds((current) => {
          const next = new Set(current);
          next.delete(message.userId);
          return next;
        });
        toast.success(t('admin.live.chat.unmuted', { name: message.displayName }));
      },
    },
  );

  const actionError = remove.error ?? mute.error ?? unmute.error;
  const messages = query.data ?? [];

  return (
    <section aria-labelledby="live-chat-title" className="flex flex-col gap-3">
      <h2 id="live-chat-title" className="font-heading text-h6 font-semibold">
        {t('admin.live.chat.title')}
      </h2>
      {streamStatus === 'reconnecting' ? (
        <p role="status" className="text-body-s text-warning-fg">
          {t('admin.live.chat.reconnecting')}
        </p>
      ) : null}
      {query.error ? <ErrorAlert error={query.error} /> : null}
      {actionError ? <ErrorAlert error={actionError} /> : null}
      {query.data && messages.length === 0 ? (
        <p className="text-body-s text-text-muted">{t('admin.live.chat.empty')}</p>
      ) : null}
      {messages.length > 0 ? (
        <ul
          aria-label={t('admin.live.chat.title')}
          className="flex max-h-[28rem] flex-col gap-2 overflow-y-auto"
        >
          {messages.map((message) => {
            const isMuted = mutedIds.has(message.userId);
            return (
              <li
                key={message.id}
                className="flex flex-col gap-1 rounded-md border border-border-subtle p-2"
              >
                <div className="flex flex-wrap items-center gap-2 text-body-s">
                  <span className="font-semibold">{message.displayName}</span>
                  <time dateTime={message.sentAt} className="text-caption text-text-muted">
                    {formatDateTime(message.sentAt, locale)}
                  </time>
                  {isMuted ? (
                    <StatusPill tone="warning">{t('admin.live.chat.mutedBadge')}</StatusPill>
                  ) : null}
                </div>
                {/* Plain text: React escapes it (the API stores what the viewer typed). */}
                <p className="break-words text-body-m">{message.text}</p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('admin.live.chat.deleteNamed', { name: message.displayName })}
                    loading={remove.isPending && remove.variables.id === message.id}
                    onClick={() => remove.mutate(message)}
                  >
                    {t('admin.live.chat.delete')}
                  </Button>
                  {isMuted ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('admin.live.chat.unmuteNamed', { name: message.displayName })}
                      loading={unmute.isPending && unmute.variables.userId === message.userId}
                      onClick={() => unmute.mutate(message)}
                    >
                      {t('admin.live.chat.unmute')}
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t('admin.live.chat.muteNamed', { name: message.displayName })}
                      loading={mute.isPending && mute.variables.userId === message.userId}
                      onClick={() => mute.mutate(message)}
                    >
                      {t('admin.live.chat.mute')}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
