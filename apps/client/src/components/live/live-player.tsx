'use client';

import type { LivePlayback, LiveSessionStatus } from '@repo/core';
import { useT } from '../../i18n/use-locale';
import { cn } from '../../lib/utils';

/** Only embed Cloudflare Stream players over https. */
export function isTrustedPlayerUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && url.hostname.endsWith('.cloudflarestream.com');
  } catch {
    return false;
  }
}

/** Cloudflare Stream iframe player, or the reason there is nothing to play. */
export function LivePlayer({
  playback,
  title,
  status,
  endedWhileWatching,
  className,
}: {
  /** Live input while LIVE, the recording once ENDED (null until there is one). */
  playback: LivePlayback | null;
  title: string;
  status: LiveSessionStatus;
  /** The viewer watched it end: "has ended" rather than "replay is being processed". */
  endedWhileWatching: boolean;
  className?: string;
}) {
  const t = useT();
  const iframeUrl = playback && isTrustedPlayerUrl(playback.iframeUrl) ? playback.iframeUrl : null;

  let message: string | null = null;
  if (status === 'CANCELLED') message = t('live.sessionEnded');
  else if (status === 'SCHEDULED') message = t('live.notStarted');
  else if (!iframeUrl) {
    if (status === 'LIVE') message = t('live.playerUnavailable');
    else message = endedWhileWatching ? t('live.sessionEnded') : t('live.replayProcessing');
  }

  return (
    <div className={cn('relative overflow-hidden bg-black', className)}>
      {message || !iframeUrl ? (
        <p
          role="status"
          className="absolute inset-0 flex items-center justify-center px-6 text-center text-body-l font-medium text-white"
        >
          {message}
        </p>
      ) : (
        <iframe
          src={iframeUrl}
          title={title}
          loading="lazy"
          referrerPolicy="strict-origin-when-cross-origin"
          className="absolute inset-0 size-full border-0"
          allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture; fullscreen"
        />
      )}
    </div>
  );
}
