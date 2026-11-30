import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  type Money,
  PlatformAnalyticsSummarySchema,
  PlatformAnalyticsTimeseriesSchema,
  PlatformTopCategoriesSchema,
  PlatformTopVendorsSchema,
} from '@repo/core';
import { formatMoney } from '@repo/i18n';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@repo/ui';
import { api } from '@/auth/session';
import {
  AnalyticsFilterBar,
  MetricTabs,
  Panel,
  StatTile,
} from '@/components/analytics/analytics-parts';
import { DailyBarChart } from '@/components/analytics/daily-bar-chart';
import { ErrorAlert } from '@/components/error-alert';
import { MoneyText } from '@/components/money-text';
import { useLocale } from '@/i18n/use-locale';
import {
  downloadCsv,
  effectiveRange,
  moneyToDecimal,
  toCsv,
  useAnalyticsFilter,
} from '@/lib/analytics';
import { unwrap } from '@/lib/api-error';
import { compact } from '@/lib/compact';

type Metric = 'gmv' | 'orders' | 'refunds' | 'platformRevenue';

const TOP_LIMIT = 10;

/** Platform dashboard reports (G11): KPIs, a daily chart, top shops / categories, CSV export. */
export function PlatformAnalyticsSection() {
  const { t, locale } = useLocale();
  const { filter, update } = useAnalyticsFilter();
  const range = effectiveRange(filter);
  const query = compact({ from: range.from, to: range.to, currency: filter.currency });
  const [metric, setMetric] = useState<Metric>('gmv');

  const summary = useQuery({
    queryKey: ['platform', 'analytics', 'summary', query],
    queryFn: () =>
      unwrap(api.GET('/v1/platform/analytics/summary', { params: { query } })).then((data) =>
        PlatformAnalyticsSummarySchema.parse(data),
      ),
  });
  const series = useQuery({
    queryKey: ['platform', 'analytics', 'timeseries', query],
    queryFn: () =>
      unwrap(api.GET('/v1/platform/analytics/timeseries', { params: { query } })).then((data) =>
        PlatformAnalyticsTimeseriesSchema.parse(data),
      ),
  });
  const topQuery = { ...query, limit: TOP_LIMIT, locale };
  const vendors = useQuery({
    queryKey: ['platform', 'analytics', 'top-vendors', topQuery],
    queryFn: () =>
      unwrap(api.GET('/v1/platform/analytics/top-vendors', { params: { query: topQuery } })).then(
        (data) => PlatformTopVendorsSchema.parse(data),
      ),
  });
  const categories = useQuery({
    queryKey: ['platform', 'analytics', 'top-categories', topQuery],
    queryFn: () =>
      unwrap(
        api.GET('/v1/platform/analytics/top-categories', { params: { query: topQuery } }),
      ).then((data) => PlatformTopCategoriesSchema.parse(data)),
  });

  const s = summary.data;
  const currency = s?.currency ?? series.data?.currency;
  const money = (m: Money) => formatMoney(m, locale);
  const metrics: { key: Metric; label: string }[] = [
    { key: 'gmv', label: t('admin.analytics.tiles.gmv') },
    { key: 'orders', label: t('admin.analytics.tiles.orders') },
    { key: 'refunds', label: t('admin.analytics.tiles.refunds') },
    { key: 'platformRevenue', label: t('admin.analytics.tiles.platformRevenue') },
  ];
  const points =
    series.data?.points.map((p) => ({
      date: p.date,
      value: metric === 'orders' ? p.orders : p[metric].amount,
    })) ?? [];
  const formatPoint = (value: number) =>
    metric === 'orders' || currency === undefined
      ? String(value)
      : formatMoney({ amount: value, currency }, locale);

  function exportCsv() {
    const data = series.data;
    if (!data) return;
    const header = [
      t('admin.analytics.date'),
      `${t('admin.analytics.tiles.gmv')} (${data.currency})`,
      t('admin.analytics.tiles.orders'),
      `${t('admin.analytics.tiles.refunds')} (${data.currency})`,
      `${t('admin.analytics.tiles.platformRevenue')} (${data.currency})`,
    ];
    const rows = data.points.map((p) => [
      p.date,
      moneyToDecimal(p.gmv),
      p.orders,
      moneyToDecimal(p.refunds),
      moneyToDecimal(p.platformRevenue),
    ]);
    downloadCsv(
      `platform-analytics_${data.from}_${data.to}_${data.currency}.csv`,
      toCsv([header, ...rows]),
    );
  }

  const error = summary.error ?? series.error ?? vendors.error ?? categories.error;
  const dash = t('admin.platform.common.none');

  return (
    <section aria-labelledby="analytics-title" className="mb-6 flex flex-col gap-4">
      <h2 id="analytics-title" className="font-heading text-h6 font-bold">
        {t('admin.analytics.title')}
      </h2>
      <AnalyticsFilterBar
        key={`${range.from}:${range.to}`}
        range={range}
        currency={currency}
        onChange={update}
        onExport={exportCsv}
        exportDisabled={!series.data}
      />
      {currency ? (
        <p className="-mt-2 text-caption text-text-muted">
          {t('admin.analytics.rangeNote', { from: range.from, to: range.to, currency })}
        </p>
      ) : null}
      {error ? <ErrorAlert error={error} /> : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatTile
          label={t('admin.analytics.tiles.gmv')}
          value={s ? money(s.gmv) : dash}
          hint={t('admin.analytics.hints.gmv')}
        />
        <StatTile label={t('admin.analytics.tiles.orders')} value={s ? String(s.orders) : dash} />
        <StatTile
          label={t('admin.analytics.tiles.averageOrderValue')}
          value={s ? money(s.averageOrderValue) : dash}
        />
        <StatTile
          label={t('admin.analytics.tiles.refunds')}
          value={s ? money(s.refunds) : dash}
          hint={s ? t('admin.analytics.hints.refundCount', { count: s.refundedSubOrders }) : null}
        />
        <StatTile label={t('admin.analytics.tiles.netGmv')} value={s ? money(s.netGmv) : dash} />
        <StatTile
          label={t('admin.analytics.tiles.platformRevenue')}
          value={s ? money(s.platformRevenue) : dash}
          hint={t('admin.analytics.hints.platformRevenue')}
        />
        <StatTile
          label={t('admin.analytics.tiles.commission')}
          value={s ? money(s.commission) : dash}
          hint={t('admin.analytics.hints.commission')}
        />
        <StatTile
          label={t('admin.analytics.tiles.platformDiscount')}
          value={s ? money(s.platformDiscount) : dash}
        />
        <StatTile
          label={t('admin.analytics.tiles.sellingVendors')}
          value={s ? String(s.sellingVendors) : dash}
          hint={s ? t('admin.analytics.hints.sellingVendors', { count: s.activeVendors }) : null}
        />
        <StatTile
          label={t('admin.analytics.tiles.newCustomers')}
          value={s ? String(s.newCustomers) : dash}
          hint={t('admin.analytics.hints.newCustomers')}
        />
      </div>

      <Panel
        title={t('admin.analytics.byDay')}
        actions={
          <MetricTabs
            label={t('admin.analytics.metric')}
            options={metrics}
            value={metric}
            onChange={setMetric}
          />
        }
      >
        {series.data ? (
          <DailyBarChart
            title={metrics.find((m) => m.key === metric)?.label ?? ''}
            points={points}
            format={formatPoint}
          />
        ) : (
          <p role="status" className="text-body-s text-text-muted">
            {t('admin.analytics.loading')}
          </p>
        )}
      </Panel>

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title={t('admin.analytics.topVendors')}>
          {vendors.data && vendors.data.items.length === 0 ? (
            <p className="text-body-s text-text-muted">{t('admin.analytics.empty')}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('admin.analytics.shop')}</TableHead>
                  <TableHead className="text-right">{t('admin.analytics.tiles.orders')}</TableHead>
                  <TableHead className="text-right">{t('admin.analytics.tiles.gmv')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {vendors.data?.items.map((v) => (
                  <TableRow key={v.vendorId}>
                    <TableCell>{v.displayName}</TableCell>
                    <TableCell className="text-right tabular-nums">{v.orders}</TableCell>
                    <TableCell className="text-right">
                      <MoneyText money={v.gmv} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Panel>
        <Panel title={t('admin.analytics.topCategories')}>
          {categories.data && categories.data.items.length === 0 ? (
            <p className="text-body-s text-text-muted">{t('admin.analytics.empty')}</p>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('admin.analytics.category')}</TableHead>
                    <TableHead className="text-right">{t('admin.analytics.units')}</TableHead>
                    <TableHead className="text-right">{t('admin.analytics.itemSales')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {categories.data?.items.map((c) => (
                    <TableRow key={c.categoryId}>
                      <TableCell>{c.name ?? t('admin.analytics.unnamed')}</TableCell>
                      <TableCell className="text-right tabular-nums">{c.units}</TableCell>
                      <TableCell className="text-right">
                        <MoneyText money={c.itemSales} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <p className="mt-2 text-caption text-text-muted">
                {t('admin.analytics.categoryNote')}
              </p>
            </>
          )}
        </Panel>
      </div>
    </section>
  );
}
