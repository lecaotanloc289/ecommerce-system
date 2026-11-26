'use client';

import { Link } from '@/i18n/navigation';
import { Play, Radio } from 'lucide-react';
import type { PublicLiveSession } from '@repo/core';
import { formatDate } from '@repo/i18n';
import { LiveBadge } from './live-badge';
import { ProductImage } from '../product/product-image';
import { useLocale } from '../../i18n/use-locale';
import { formatDateTime } from '../../lib/live';

/** Session tile for `/live`: the shop's logo on a dark tile (the API has no poster image). */
export function LiveCard({ session }: { session: PublicLiveSession }) {
  const { locale, t } = useLocale();
  const isReplay = session.status === 'ENDED';

  return (
    <Link
      href={`/live/${session.id}`}
      className="group flex flex-col overflow-hidden rounded-lg border border-border-subtle bg-bg-elevated transition-shadow hover:shadow-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus"
    >
      <div className="relative flex aspect-[3/4] w-full items-center justify-center bg-gradient-to-b from-black/75 to-black">
        {session.vendor.logoUrl ? (
          <ProductImage
            src={session.vendor.logoUrl}
            alt=""
            className="size-20 rounded-full object-cover ring-2 ring-white/40 transition-transform duration-300 group-hover:scale-105"
          />
        ) : (
          <Radio className="size-12 text-white/70" aria-hidden />
        )}
        <div className="absolute left-3 top-3 flex items-center gap-2">
          <LiveBadge status={session.status} />
        </div>
        {isReplay ? (
          <span className="absolute inset-0 flex items-center justify-center bg-black/20">
            <span className="inline-flex size-12 items-center justify-center rounded-full bg-bg-elevated/90 text-text-primary">
              <Play className="size-5" aria-hidden />
            </span>
          </span>
        ) : null}
      </div>
      <div className="flex flex-1 flex-col gap-1.5 p-4">
        <h3 className="line-clamp-2 text-body-m font-medium text-text-primary transition-colors group-hover:text-brand-text">
          {session.title}
        </h3>
        <span className="text-body-s text-text-muted">
          {t('live.byVendor', { vendor: session.vendor.displayName })}
        </span>
        <span className="mt-auto pt-1 text-body-s text-text-body">
          {session.status === 'SCHEDULED' && session.scheduledAt
            ? t('live.startsAt', { time: formatDateTime(session.scheduledAt, locale) })
            : null}
          {isReplay && session.endedAt
            ? t('live.streamedOn', { date: formatDate(session.endedAt, locale) })
            : null}
        </span>
      </div>
    </Link>
  );
}
