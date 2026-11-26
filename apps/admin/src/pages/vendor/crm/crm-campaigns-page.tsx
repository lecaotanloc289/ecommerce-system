import { Link } from 'react-router';
import { Plus } from 'lucide-react';
import { CrmCampaignPageSchema, type CrmCampaign } from '@repo/core';
import { formatDate, formatDateTime } from '@repo/i18n';
import { buttonVariants } from '@repo/ui';
import { api } from '@/auth/session';
import { DataTable, type Column } from '@/components/data-table';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';
import { useCursorList } from '@/lib/use-cursor-list';
import { CampaignStatusBadge, CRM_KEY, CrmNav } from './crm-common';

/** `/vendor/crm/campaigns` — own campaigns, newest first, with delivery stats (C10). */
export function CrmCampaignsPage() {
  const { t, locale } = useLocale();
  const list = useCursorList<CrmCampaign>([...CRM_KEY, 'campaigns'], (cursor) =>
    unwrap(
      api.GET('/v1/vendor/crm/campaigns', { params: { query: compact({ cursor, limit: 20 }) } }),
    ).then((data) => CrmCampaignPageSchema.parse(data)),
  );

  const columns: Column<CrmCampaign>[] = [
    {
      key: 'name',
      header: t('admin.crm.campaigns.name'),
      cell: (row) => (
        <Link
          to={`/vendor/crm/campaigns/${row.id}`}
          className="font-semibold text-text-link hover:underline"
        >
          {row.name}
        </Link>
      ),
    },
    {
      key: 'status',
      header: t('admin.crm.campaigns.status'),
      cell: (row) => <CampaignStatusBadge status={row.status} />,
    },
    {
      key: 'send',
      header: t('admin.crm.campaigns.sendTime'),
      cell: (row) => (row.scheduledAt ? formatDateTime(row.scheduledAt, locale) : '—'),
    },
    {
      key: 'recipients',
      header: t('admin.crm.campaigns.recipients'),
      cell: (row) => row.recipientCount,
    },
    {
      key: 'delivery',
      header: t('admin.crm.campaigns.delivery'),
      cell: (row) => `${row.stats.sent} / ${row.stats.skipped} / ${row.stats.failed}`,
    },
    {
      key: 'redemptions',
      header: t('admin.crm.campaigns.redemptions'),
      cell: (row) => row.stats.couponRedemptions,
    },
    {
      key: 'created',
      header: t('admin.crm.campaigns.created'),
      cell: (row) => formatDate(row.createdAt, locale),
    },
  ];

  return (
    <>
      <PageHeader
        title={t('admin.crm.nav')}
        description={t('admin.crm.campaigns.description')}
        actions={
          <Link to="/vendor/crm/campaigns/new" className={buttonVariants()}>
            <Plus className="size-4" aria-hidden />
            {t('admin.crm.campaigns.new')}
          </Link>
        }
      />
      <CrmNav />
      <DataTable
        columns={columns}
        rows={list.items}
        getKey={(row) => row.id}
        isLoading={list.isPending}
        error={list.error}
        emptyText={t('admin.crm.campaigns.empty')}
        hasNextPage={list.hasNextPage}
        isFetchingNextPage={list.isFetchingNextPage}
        onLoadMore={() => void list.fetchNextPage()}
      />
    </>
  );
}
