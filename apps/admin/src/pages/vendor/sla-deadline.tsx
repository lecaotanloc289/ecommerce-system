import { useEffect, useState } from 'react';
import type { SubOrderSlaDeadlineView } from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import { StatusPill } from '@/components/status-badge';
import { useLocale, type TFunction } from '@/i18n/use-locale';

const MINUTE_MS = 60_000;

/** "2d 5h" / "5h 12m" / "12m" for a positive duration; minutes are rounded up (never "0m"). */
export function formatRemaining(ms: number, t: TFunction): string {
  const totalMinutes = Math.max(1, Math.ceil(ms / MINUTE_MS));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return t('admin.orderLifecycle.durationDays', { days, hours });
  if (hours > 0) return t('admin.orderLifecycle.durationHours', { hours, minutes });
  return t('admin.orderLifecycle.durationMinutes', { minutes });
}

const LABEL = {
  ACCEPT: 'admin.orderLifecycle.deadlineAccept',
  SHIP: 'admin.orderLifecycle.deadlineShip',
  AUTO_DELIVER: 'admin.orderLifecycle.deadlineAutoDeliver',
} as const;

/** Re-renders once a minute so the countdown stays current. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * Countdown to the deadline of the sub-order's current phase (G5): accept / ship (the order is
 * refunded automatically after it) or auto-deliver. Red under 12 h, "Overdue" past it (the SLA job
 * acts on its next run). Exact time in the tooltip.
 */
export function SlaDeadline({ deadline }: { deadline: SubOrderSlaDeadlineView | null }) {
  const { t, locale } = useLocale();
  const now = useNow();
  if (!deadline) return null;
  const remaining = new Date(deadline.dueAt).getTime() - now;
  const urgent = deadline.kind !== 'AUTO_DELIVER' && remaining < 12 * 60 * MINUTE_MS;
  return (
    <span title={formatDateTime(deadline.dueAt, locale)}>
      <StatusPill tone={remaining <= 0 ? 'danger' : urgent ? 'warning' : 'neutral'}>
        {remaining <= 0
          ? t('admin.orderLifecycle.overdue')
          : t(LABEL[deadline.kind], { time: formatRemaining(remaining, t) })}
      </StatusPill>
    </span>
  );
}
