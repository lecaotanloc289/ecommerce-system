import { Link, useSearchParams } from 'react-router';
import {
  CrmCustomerPageSchema,
  CrmTagSchema,
  CustomerSegmentSchema,
  type CrmCustomerSummary,
} from '@repo/core';
import { formatDate } from '@repo/i18n';
import { api } from '@/auth/session';
import { DataTable, type Column } from '@/components/data-table';
import { FilterBar, FilterSelect, SearchForm } from '@/components/filter-bar';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';
import { useCursorList } from '@/lib/use-cursor-list';
import { CRM_KEY, CrmNav, formatSpend, SegmentBadge } from './crm-common';

const SORTS = ['last_order', 'order_count'] as const;
type Sort = (typeof SORTS)[number];
const isSort = (value: string | null): value is Sort => SORTS.some((sort) => sort === value);

/**
 * `/vendor/crm` — the shop's customers (C1), filtered by segment / tag / name or id. Filters live
 * in the URL (`?segment=&tag=&q=&sort=`) so the segments page can link here. No email / phone (C4).
 */
export function CrmCustomersPage() {
  const { t, locale } = useLocale();
  const [searchParams, setSearchParams] = useSearchParams();
  const segment = CustomerSegmentSchema.safeParse(searchParams.get('segment')).data;
  const tag = CrmTagSchema.safeParse(searchParams.get('tag') ?? '').data;
  const q = searchParams.get('q') ?? '';
  const rawSort = searchParams.get('sort');
  const sort: Sort = isSort(rawSort) ? rawSort : 'last_order';

  const setFilter = (name: string, value: string) =>
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (value) next.set(name, value);
        else next.delete(name);
        return next;
      },
      { replace: true },
    );

  const list = useCursorList<CrmCustomerSummary>(
    [...CRM_KEY, 'customers', { segment, tag, q, sort }],
    (cursor) =>
      unwrap(
        api.GET('/v1/vendor/crm/customers', {
          params: {
            query: compact({ segment, tag, q: q || undefined, sort, cursor, limit: 20 }),
          },
        }),
      ).then((data) => CrmCustomerPageSchema.parse(data)),
  );

  const columns: Column<CrmCustomerSummary>[] = [
    {
      key: 'name',
      header: t('admin.crm.customers.customer'),
      cell: (row) => (
        <Link
          to={`/vendor/crm/customers/${row.customerId}`}
          className="font-semibold text-text-link hover:underline"
        >
          {row.name}
        </Link>
      ),
    },
    {
      key: 'segment',
      header: t('admin.crm.customers.segmentColumn'),
      cell: (row) => <SegmentBadge segment={row.segment} />,
    },
    {
      key: 'orders',
      header: t('admin.crm.customers.orders'),
      cell: (row) => row.orderCount,
    },
    {
      key: 'spend',
      header: t('admin.crm.customers.spend'),
      cell: (row) => formatSpend(row.spend, locale),
    },
    {
      key: 'last',
      header: t('admin.crm.customers.lastOrder'),
      cell: (row) => formatDate(row.lastOrderAt, locale),
    },
    {
      key: 'province',
      header: t('admin.crm.customers.province'),
      cell: (row) => row.province ?? '—',
    },
    {
      key: 'tags',
      header: t('admin.crm.customers.tags'),
      cell: (row) => (row.tags.length > 0 ? row.tags.join(', ') : '—'),
    },
    {
      key: 'marketing',
      header: t('admin.crm.customers.marketing'),
      cell: (row) =>
        row.marketingOptIn ? t('admin.crm.customers.optedIn') : t('admin.crm.customers.notOptedIn'),
    },
  ];

  return (
    <>
      <PageHeader title={t('admin.crm.nav')} description={t('admin.crm.customers.description')} />
      <CrmNav />
      <FilterBar>
        <FilterSelect
          label={t('admin.crm.customers.segmentFilter')}
          value={segment ?? ''}
          onChange={(e) => setFilter('segment', e.target.value)}
        >
          <option value="">{t('admin.crm.customers.allSegments')}</option>
          {CustomerSegmentSchema.options.map((value) => (
            <option key={value} value={value}>
              {t(`admin.crm.segment.${value}`)}
            </option>
          ))}
        </FilterSelect>
        <FilterSelect
          label={t('admin.crm.customers.sort')}
          value={sort}
          onChange={(e) => setFilter('sort', e.target.value === 'last_order' ? '' : e.target.value)}
        >
          <option value="last_order">{t('admin.crm.customers.sortLastOrder')}</option>
          <option value="order_count">{t('admin.crm.customers.sortOrderCount')}</option>
        </FilterSelect>
        <SearchForm
          key={`q-${q}`}
          value={q}
          onSearch={(value) => setFilter('q', value)}
          placeholder={t('admin.crm.customers.search')}
        />
        <SearchForm
          key={`tag-${tag ?? ''}`}
          value={tag ?? ''}
          onSearch={(value) => setFilter('tag', CrmTagSchema.safeParse(value).data ?? '')}
          placeholder={t('admin.crm.customers.tagFilter')}
        />
      </FilterBar>
      <DataTable
        columns={columns}
        rows={list.items}
        getKey={(row) => row.customerId}
        isLoading={list.isPending}
        error={list.error}
        emptyText={t('admin.crm.customers.empty')}
        hasNextPage={list.hasNextPage}
        isFetchingNextPage={list.isFetchingNextPage}
        onLoadMore={() => void list.fetchNextPage()}
      />
    </>
  );
}
