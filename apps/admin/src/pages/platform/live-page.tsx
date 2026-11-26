import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  LiveSessionStatusSchema,
  TerminateLiveSessionSchema,
  VendorLiveSessionSchema,
  type LiveSessionStatus,
  type VendorLiveSession,
} from '@repo/core';
import { Button, toast } from '@repo/ui';
import { api } from '@/auth/session';
import { ConfirmReasonDialog } from '@/components/confirm-reason-dialog';
import { DataTable, type Column } from '@/components/data-table';
import { FilterBar, FilterSelect } from '@/components/filter-bar';
import { LiveSessionTime, LiveStatusBadge } from '@/components/live-status';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { compact } from '@/lib/compact';
import { unwrap } from '@/lib/api-error';
import { useApiMutation } from '@/lib/use-api-mutation';

const PLATFORM_LIVE_KEY = ['platform', 'live'] as const;
/** `TerminateLiveSessionSchema.reason` minimum (trimmed). */
const MIN_TERMINATE_REASON = 3;

/** `/platform/live` — every vendor's live sessions (max 100) + terminate a LIVE one with a reason. */
export function LivePage() {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<LiveSessionStatus | ''>('');
  const [target, setTarget] = useState<VendorLiveSession | null>(null);

  const query = useQuery({
    queryKey: [...PLATFORM_LIVE_KEY, status],
    queryFn: () =>
      unwrap(
        api.GET('/v1/platform/live-sessions', {
          params: { query: compact({ status: status || undefined }) },
        }),
      ).then((data) => VendorLiveSessionSchema.array().parse(data)),
  });

  const terminate = useApiMutation(
    (vars: { id: string; reason: string }, headers) =>
      unwrap(
        api.POST('/v1/platform/live-sessions/{id}/terminate', {
          params: { path: { id: vars.id } },
          body: TerminateLiveSessionSchema.parse({ reason: vars.reason }),
          headers: { ...headers },
        }),
      ),
    {
      onSuccess: async () => {
        toast.success(t('admin.live.platform.terminated'));
        setTarget(null);
        await queryClient.invalidateQueries({ queryKey: PLATFORM_LIVE_KEY });
      },
      // 409 = it ended meanwhile: refresh the list behind the dialog.
      onError: () => void queryClient.invalidateQueries({ queryKey: PLATFORM_LIVE_KEY }),
    },
  );

  const columns: Column<VendorLiveSession>[] = [
    {
      key: 'title',
      header: t('admin.live.common.title'),
      cell: (row) => <span className="font-medium">{row.title}</span>,
    },
    {
      key: 'shop',
      header: t('admin.live.platform.shop'),
      cell: (row) => <span className="font-mono text-body-s">{row.vendorId}</span>,
    },
    {
      key: 'status',
      header: t('admin.live.common.status'),
      cell: (row) => (
        <div className="flex flex-col gap-1">
          <LiveStatusBadge status={row.status} />
          {row.endReason ? (
            <span className="text-body-s text-text-muted">
              {t(`admin.live.endReason.${row.endReason}`)}
            </span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'when',
      header: t('admin.live.common.when'),
      cell: (row) => <LiveSessionTime session={row} />,
    },
    { key: 'peak', header: t('admin.live.common.peakViewers'), cell: (row) => row.peakViewers },
    {
      key: 'note',
      header: t('admin.live.platform.endNote'),
      cell: (row) => row.endNote ?? '—',
    },
    {
      key: 'actions',
      header: <span className="sr-only">{t('admin.platform.common.details')}</span>,
      cell: (row) =>
        row.status === 'LIVE' ? (
          <Button
            size="sm"
            variant="destructive"
            aria-label={t('admin.live.platform.terminateNamed', { title: row.title })}
            onClick={() => {
              terminate.reset();
              terminate.resetAction();
              setTarget(row);
            }}
          >
            {t('admin.live.platform.terminate')}
          </Button>
        ) : null,
    },
  ];

  return (
    <>
      <PageHeader title={t('admin.live.nav')} description={t('admin.live.common.listLimit')} />
      <FilterBar>
        <FilterSelect
          label={t('admin.live.common.status')}
          value={status}
          onChange={(event) => {
            const parsed = LiveSessionStatusSchema.safeParse(event.target.value);
            setStatus(parsed.success ? parsed.data : '');
          }}
        >
          <option value="">{t('admin.live.common.allStatuses')}</option>
          {LiveSessionStatusSchema.options.map((value) => (
            <option key={value} value={value}>
              {t(`admin.live.status.${value}`)}
            </option>
          ))}
        </FilterSelect>
      </FilterBar>
      <DataTable
        columns={columns}
        rows={query.data ?? []}
        getKey={(row) => row.id}
        isLoading={query.isPending}
        error={query.error}
        emptyText={t('admin.live.platform.empty')}
        hasNextPage={false}
        isFetchingNextPage={false}
        onLoadMore={() => undefined}
      />
      <ConfirmReasonDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
        title={t('admin.live.platform.terminateTitle')}
        description={`${target?.title ?? ''} — ${t('admin.live.platform.terminateDescription')}`}
        confirmLabel={t('admin.live.platform.terminate')}
        minLength={{
          length: MIN_TERMINATE_REASON,
          message: t('admin.live.platform.reasonTooShort', { min: MIN_TERMINATE_REASON }),
        }}
        destructive
        pending={terminate.isPending}
        error={terminate.error}
        onConfirm={(reason) => target && terminate.mutate({ id: target.id, reason })}
      />
    </>
  );
}
