import { useState } from 'react';
import { Link } from 'react-router';
import {
  formatOrderCode,
  ZaloMessagePageSchema,
  ZaloMessageStatusSchema,
  type ZaloMessage,
  type ZaloMessageStatus,
} from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import { DataTable, type Column } from '@/components/data-table';
import { FilterSelect } from '@/components/filter-bar';
import { StatusPill, type StatusTone } from '@/components/status-badge';
import { api } from '@/auth/session';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { useCursorList } from '@/lib/use-cursor-list';

const STATUS_TONE: Record<ZaloMessageStatus, StatusTone> = {
  PENDING: 'neutral',
  SENDING: 'info',
  SENT: 'success',
  SKIPPED: 'warning',
  FAILED: 'danger',
};

/** Delivery log of the shop's automated Zalo messages, newest first (owner + staff). */
export function ZaloLogSection() {
  const { t, locale } = useLocale();
  const [status, setStatus] = useState<ZaloMessageStatus | undefined>(undefined);

  const list = useCursorList<ZaloMessage>(['vendor', 'zalo', 'messages', status ?? ''], (cursor) =>
    unwrap(
      api.GET('/v1/vendor/zalo/messages', {
        params: {
          query: { limit: 20, ...(cursor ? { cursor } : {}), ...(status ? { status } : {}) },
        },
      }),
    ).then((data) => ZaloMessagePageSchema.parse(data)),
  );

  const columns: Column<ZaloMessage>[] = [
    {
      key: 'scheduled',
      header: t('admin.zalo.log.scheduled'),
      cell: (row) => formatDateTime(row.scheduledAt, locale),
    },
    {
      key: 'event',
      header: t('admin.zalo.log.event'),
      cell: (row) => t(`admin.zalo.event.${row.event}`),
    },
    {
      key: 'order',
      header: t('admin.zalo.log.order'),
      cell: (row) => (
        <Link to={`/vendor/orders/${row.subOrderId}`} className="text-text-link hover:underline">
          {/* The code the customer sees in the message (parent order), linked to this shop's sub-order. */}
          {formatOrderCode(row.orderId)}
        </Link>
      ),
    },
    {
      key: 'status',
      header: t('admin.zalo.log.status'),
      cell: (row) => (
        <div className="flex flex-col items-start gap-1">
          <StatusPill tone={STATUS_TONE[row.status]}>
            {t(`admin.zalo.messageStatus.${row.status}`)}
          </StatusPill>
          {row.skipReason ? (
            <span className="text-caption text-text-muted">
              {t(`admin.zalo.skipReason.${row.skipReason}`)}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'sent',
      header: t('admin.zalo.log.sent'),
      cell: (row) => (row.sentAt ? formatDateTime(row.sentAt, locale) : '—'),
    },
    {
      key: 'message',
      header: t('admin.zalo.log.message'),
      className: 'max-w-sm',
      cell: (row) =>
        row.renderedBody ? (
          <span className="line-clamp-2 whitespace-pre-line text-body-s">{row.renderedBody}</span>
        ) : (
          '—'
        ),
    },
  ];

  return (
    <section aria-labelledby="zalo-log-heading">
      <h2
        id="zalo-log-heading"
        className="mb-3 font-heading text-body-l font-semibold text-text-primary"
      >
        {t('admin.zalo.log.heading')}
      </h2>
      <div className="mb-4">
        <FilterSelect
          label={t('admin.zalo.log.status')}
          value={status ?? ''}
          onChange={(event) => {
            const next = ZaloMessageStatusSchema.safeParse(event.target.value);
            setStatus(next.success ? next.data : undefined);
          }}
        >
          <option value="">{t('admin.zalo.log.all')}</option>
          {ZaloMessageStatusSchema.options.map((option) => (
            <option key={option} value={option}>
              {t(`admin.zalo.messageStatus.${option}`)}
            </option>
          ))}
        </FilterSelect>
      </div>
      <DataTable
        columns={columns}
        rows={list.items}
        getKey={(row) => row.id}
        isLoading={list.isPending}
        error={list.error}
        emptyText={t('admin.zalo.log.empty')}
        hasNextPage={list.hasNextPage}
        isFetchingNextPage={list.isFetchingNextPage}
        onLoadMore={() => void list.fetchNextPage()}
      />
    </section>
  );
}
