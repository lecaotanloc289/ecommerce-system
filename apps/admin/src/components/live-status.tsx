import type { LiveSessionStatus, VendorLiveSession } from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import { useLocale } from '@/i18n/use-locale';
import { StatusPill, type StatusTone } from './status-badge';

const LIVE_TONE: Record<LiveSessionStatus, StatusTone> = {
  SCHEDULED: 'info',
  LIVE: 'danger',
  ENDED: 'neutral',
  CANCELLED: 'neutral',
};

/** Translated badge for a live session status (vendor studio + platform oversight). */
export function LiveStatusBadge({ status }: { status: LiveSessionStatus }) {
  const { t } = useLocale();
  return <StatusPill tone={LIVE_TONE[status]}>{t(`admin.live.status.${status}`)}</StatusPill>;
}

/** The most relevant time of a session: ended › started › scheduled. */
export function LiveSessionTime({ session }: { session: VendorLiveSession }) {
  const { t, locale } = useLocale();
  if (session.endedAt) {
    return <>{t('admin.live.common.endedAt', { time: formatDateTime(session.endedAt, locale) })}</>;
  }
  if (session.startedAt) {
    return (
      <>{t('admin.live.common.startedAt', { time: formatDateTime(session.startedAt, locale) })}</>
    );
  }
  if (session.scheduledAt) {
    return (
      <>
        {t('admin.live.common.scheduledFor', {
          time: formatDateTime(session.scheduledAt, locale),
        })}
      </>
    );
  }
  return <span className="text-text-muted">{t('admin.live.common.notScheduled')}</span>;
}
