import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CancelCrmCampaignSchema,
  CrmCampaignPageSchema,
  CrmCampaignStatusSchema,
  PlatformVendorPageSchema,
  VendorIdSchema,
  type CrmCampaign,
} from '@repo/core';
import { formatDate, formatDateTime } from '@repo/i18n';
import { Button, toast } from '@repo/ui';
import { api } from '@/auth/session';
import { ConfirmReasonDialog } from '@/components/confirm-reason-dialog';
import { CursorTable, type Column } from '@/components/cursor-table';
import { FilterBar, FilterSelect } from '@/components/filter-bar';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';
import { useApiMutation } from '@/lib/use-api-mutation';
import { useCursorList } from '@/lib/use-cursor-list';
import { CampaignStatusBadge } from '@/pages/vendor/crm/crm-common';

const CAMPAIGNS_KEY = ['platform', 'crm-campaigns'] as const;

/** The platform can stop a campaign until it has finished sending (server: DRAFT / SCHEDULED / SENDING). */
const STOPPABLE = new Set<CrmCampaign['status']>(['DRAFT', 'SCHEDULED', 'SENDING']);

/** The API's minimum reason length (core `CancelCrmCampaignSchema`), checked before sending. */
const REASON_MIN_LENGTH = CancelCrmCampaignSchema.shape.reason.minLength ?? 1;

/**
 * `/platform/crm` — every shop's CRM campaigns (C13 anti-abuse): status / shop filters and
 * "Stop" with a reason. Campaign rows carry no shop, so the shop is a filter (first 100 shops).
 */
export function PlatformCrmCampaignsPage() {
  const { t, locale } = useLocale();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState('');
  const [vendor, setVendor] = useState('');
  const [target, setTarget] = useState<CrmCampaign | null>(null);
  const parsedStatus = CrmCampaignStatusSchema.safeParse(status).data;
  const vendorId = VendorIdSchema.safeParse(vendor).data;

  const vendors = useQuery({
    queryKey: ['platform', 'vendors', 'crm-filter'],
    queryFn: () =>
      unwrap(api.GET('/v1/platform/vendors', { params: { query: { limit: 100 } } })).then((data) =>
        PlatformVendorPageSchema.parse(data),
      ),
  });

  const list = useCursorList<CrmCampaign>(
    [...CAMPAIGNS_KEY, 'list', parsedStatus, vendorId],
    (cursor) =>
      unwrap(
        api.GET('/v1/platform/crm/campaigns', {
          params: { query: compact({ status: parsedStatus, vendorId, cursor, limit: 20 }) },
        }),
      ).then((data) => CrmCampaignPageSchema.parse(data)),
  );

  const stop = useApiMutation(
    (v: { id: string; reason: string }, headers) =>
      unwrap(
        api.POST('/v1/platform/crm/campaigns/{id}/cancel', {
          params: { path: { id: v.id }, header: headers },
          body: { reason: v.reason },
        }),
      ),
    {
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: CAMPAIGNS_KEY });
        setTarget(null);
        toast.success(t('admin.crm.platform.stopped'));
      },
    },
  );

  const columns: Column<CrmCampaign>[] = [
    {
      header: t('admin.crm.platform.campaign'),
      cell: (c) => <span className="font-medium">{c.name}</span>,
    },
    {
      // What the shop is sending is what staff judge abuse on (Vietnamese text is always set).
      header: t('admin.crm.platform.message'),
      cell: (c) => (
        <p className="line-clamp-2 max-w-xs whitespace-pre-wrap text-body-s" title={c.templateVi}>
          {c.templateVi}
        </p>
      ),
    },
    {
      header: t('admin.platform.common.statusFilter'),
      cell: (c) => <CampaignStatusBadge status={c.status} />,
    },
    {
      header: t('admin.crm.campaigns.sendTime'),
      cell: (c) => (c.scheduledAt ? formatDateTime(c.scheduledAt, locale) : '—'),
    },
    { header: t('admin.crm.campaigns.recipients'), cell: (c) => c.recipientCount },
    {
      header: t('admin.crm.campaigns.delivery'),
      cell: (c) => `${c.stats.sent} / ${c.stats.skipped} / ${c.stats.failed}`,
    },
    { header: t('admin.platform.common.created'), cell: (c) => formatDate(c.createdAt, locale) },
    {
      header: t('admin.platform.common.details'),
      cell: (c) =>
        STOPPABLE.has(c.status) ? (
          <Button
            size="sm"
            variant="destructive"
            aria-label={t('admin.crm.platform.stopNamed', { name: c.name })}
            onClick={() => setTarget(c)}
          >
            {t('admin.crm.platform.stop')}
          </Button>
        ) : null,
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.crm.platform.nav')}
        description={t('admin.crm.platform.description')}
      />
      <FilterBar>
        <FilterSelect
          label={t('admin.platform.common.statusFilter')}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">{t('admin.platform.common.allStatuses')}</option>
          {CrmCampaignStatusSchema.options.map((value) => (
            <option key={value} value={value}>
              {t(`admin.crm.status.${value}`)}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect
          label={t('admin.crm.platform.vendorFilter')}
          value={vendor}
          onChange={(e) => setVendor(e.target.value)}
        >
          <option value="">{t('admin.crm.platform.allVendors')}</option>
          {vendors.data?.items.map((v) => (
            <option key={v.id} value={v.id}>
              {v.displayName}
            </option>
          ))}
        </FilterSelect>
      </FilterBar>
      <CursorTable
        list={list}
        columns={columns}
        rowKey={(c) => c.id}
        caption={t('admin.crm.platform.nav')}
      />
      <ConfirmReasonDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) {
            setTarget(null);
            stop.reset();
            stop.resetAction();
          }
        }}
        title={t('admin.crm.platform.stopTitle')}
        description={`${target?.name ?? ''} — ${t('admin.crm.platform.stopDescription')}`}
        confirmLabel={t('admin.crm.platform.stop')}
        destructive
        minLength={REASON_MIN_LENGTH}
        pending={stop.isPending}
        error={stop.error}
        onConfirm={(reason) => target && stop.mutate({ id: target.id, reason })}
      />
    </>
  );
}
