'use client';

import * as React from 'react';
import { Link } from '@/i18n/navigation';
import { Send } from 'lucide-react';
import { Button } from '@repo/ui';
import type { LiveChatMessage } from '@repo/core';
import { useLocale, useT } from '../../i18n/use-locale';
import { describeError } from '../../lib/api/error-message';
import { newIdempotencyKey } from '../../lib/idempotency';
import { CHAT_MAX_LENGTH } from '../../lib/live-state';
import { cn } from '../../lib/utils';
import type { AuthStatus } from '../../store/auth-store';

const STICK_THRESHOLD_PX = 40;

/**
 * Message list. `overlay` floats over the video (mobile, pointer-events-none so the player
 * controls stay tappable); `panel` fills the desktop side column. role="log" implies polite
 * live announcements. Names and text are user content rendered as plain text (React escapes it).
 */
export function LiveChatMessages({
  messages,
  ownUserId,
  variant,
  className,
}: {
  messages: LiveChatMessage[];
  /** The signed-in viewer, whose own lines are highlighted. */
  ownUserId: string | null;
  variant: 'overlay' | 'panel';
  className?: string;
}) {
  const t = useT();
  const listRef = React.useRef<HTMLUListElement>(null);
  const stickRef = React.useRef(true);
  const isOverlay = variant === 'overlay';

  const onScroll = () => {
    const el = listRef.current;
    if (el) {
      stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD_PX;
    }
  };

  React.useEffect(() => {
    const el = listRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  return (
    <ul
      ref={listRef}
      role="log"
      aria-label={t('live.chatTitle')}
      onScroll={onScroll}
      className={cn(
        'flex flex-col gap-1.5 overflow-y-auto',
        isOverlay
          ? 'pointer-events-none max-h-44 px-3 pb-3 text-white [mask-image:linear-gradient(to_bottom,transparent,black_30%)]'
          : 'min-h-0 flex-1 p-4',
        className,
      )}
    >
      {messages.length === 0 ? (
        <li className={cn('text-body-s', isOverlay ? 'text-white/70' : 'text-text-muted')}>
          {t('live.chatEmpty')}
        </li>
      ) : (
        messages.map((m) => (
          <li
            key={m.id}
            className={cn(
              'break-words text-body-s',
              isOverlay
                ? 'w-fit max-w-[85%] rounded-lg bg-black/40 px-2 py-1 backdrop-blur-sm'
                : 'text-text-body',
            )}
          >
            <span
              className={cn(
                'mr-1.5 font-semibold',
                isOverlay
                  ? 'text-white/80'
                  : m.userId === ownUserId
                    ? 'text-brand-text'
                    : 'text-text-muted',
              )}
            >
              {m.displayName}
            </span>
            {m.text}
          </li>
        ))
      )}
    </ul>
  );
}

/**
 * Composer (or the sign-in prompt) plus optional extra controls such as the heart button. One
 * `clientMessageId` per typed message: kept while the send is retried, replaced once it is sent
 * or the text changes, so a retry after a lost reply replays instead of posting twice.
 */
export function LiveChatComposer({
  authStatus,
  signInHref,
  onSend,
  actions,
  className,
}: {
  authStatus: AuthStatus;
  /** Sign-in link that returns to this page. */
  signInHref: string;
  onSend: (text: string, clientMessageId: string) => Promise<void>;
  actions?: React.ReactNode;
  className?: string;
}) {
  const { locale, t } = useLocale();
  const [draft, setDraft] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const keyRef = React.useRef<string | null>(null);

  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!draft.trim() || sending) return;
    const text = draft;
    keyRef.current ??= newIdempotencyKey();
    setSending(true);
    setError(null);
    try {
      await onSend(text, keyRef.current);
      keyRef.current = null;
      // Text typed while the message was being sent is the next message: keep it.
      setDraft((current) => (current === text ? '' : current));
    } catch (err) {
      setError(describeError(locale, err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={cn('flex flex-col gap-1', className)}>
      <div className="flex items-center gap-2">
        {authStatus === 'authenticated' ? (
          <form onSubmit={(e) => void submit(e)} className="flex min-w-0 flex-1 items-center gap-2">
            <input
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                keyRef.current = null;
                setError(null);
              }}
              maxLength={CHAT_MAX_LENGTH}
              aria-label={t('live.chatPlaceholder')}
              placeholder={t('live.chatPlaceholder')}
              className="h-10 min-w-0 flex-1 rounded-full border border-border-default bg-bg-page px-4 text-body-s text-text-body outline-none placeholder:text-text-placeholder focus-visible:ring-2 focus-visible:ring-border-focus"
            />
            <Button
              type="submit"
              size="icon"
              aria-label={t('live.chatSend')}
              disabled={!draft.trim() || sending}
              aria-busy={sending}
              className="size-10 shrink-0 rounded-full"
            >
              <Send className="size-4" aria-hidden />
            </Button>
          </form>
        ) : authStatus === 'anonymous' ? (
          <Link
            href={signInHref}
            className="flex h-10 min-w-0 flex-1 items-center justify-center rounded-full border border-border-default px-4 text-body-s font-medium text-brand-text hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
          >
            {t('live.chatSignInPrompt')}
          </Link>
        ) : (
          // Session still restoring: reserve the space, no flash of the sign-in prompt.
          <div aria-hidden className="h-10 min-w-0 flex-1" />
        )}
        {authStatus === 'authenticated' ? actions : null}
      </div>
      {error ? (
        <p role="alert" className="px-2 text-body-s text-danger-fg">
          {error}
        </p>
      ) : null}
    </div>
  );
}
