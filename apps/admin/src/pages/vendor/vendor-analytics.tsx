import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  type Money,
  VendorAnalyticsSummarySchema,
  VendorAnalyticsTimeseriesSchema,
  VendorTopProductsSchema,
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

type Metric = 'sales' | 'orders' | 'refunds';

const TOP_LIMIT = 10;

/**
 * The shop's reports on the vendor dashboard (owner + staff). The earnings tiles render only when
 * the API returns `earnings` (owner); staff get `null` and never see wallet / payout figures.
 */
export function VendorAnalyticsSection() {
  const { t, locale } = useLocale();
  const { filter, update } = useAnalyticsFilter();
  const range = effectiveRange(filter);
  const query = compact({ from: range.from, to: range.to, currency: filter.currency });
  const [metric, setMetric] = useState<Metric>('sales');

  const summary = useQuery({
    queryKey: ['vendor', 'analytics', 'summary', query],
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/analytics/summary', { params: { query } })).then((data) =>
        VendorAnalyticsSummarySchema.parse(data),
      ),
  });
  const series = useQuery({
    queryKey: ['vendor', 'analytics', 'timeseries', query],
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/analytics/timeseries', { params: { query } })).then((data) =>
        VendorAnalyticsTimeseriesSchema.parse(data),
      ),
  });
  const topQuery = { ...query, limit: TOP_LIMIT, locale };
  const products = useQuery({
    queryKey: ['vendor', 'analytics', 'top-products', topQuery],
    queryFn: () =>
      unwrap(api.GET('/v1/vendor/analytics/top-products', { params: { query: topQuery } })).then(
        (data) => VendorTopProductsSchema.parse(data),
      ),
  });

  const s = summary.data;
  const currency = s?.currency ?? series.data?.currency;
  const money = (m: Money) => formatMoney(m, locale);
  const metrics: { key: Metric; label: string }[] = [
    { key: 'sales', label: t('admin.analytics.tiles.sales') },
    { key: 'orders', label: t('admin.analytics.tiles.orders') },
    { key: 'refunds', label: t('admin.analytics.tiles.refunds') },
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
      `${t('admin.analytics.tiles.sales')} (${data.currency})`,
      t('admin.analytics.tiles.orders'),
      `${t('admin.analytics.tiles.refunds')} (${data.currency})`,
    ];
    const rows = data.points.map((p) => [
      p.date,
      moneyToDecimal(p.sales),
      p.orders,
      moneyToDecimal(p.refunds),
    ]);
    downloadCsv(
      `shop-analytics_${data.from}_${data.to}_${data.currency}.csv`,
      toCsv([header, ...rows]),
    );
  }

  const error = summary.error ?? series.error ?? products.error;
  const dash = t('admin.platform.common.none');

  return (
    <section aria-labelledby="analytics-title" className="mt-6 flex flex-col gap-4">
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
          label={t('admin.analytics.tiles.sales')}
          value={s ? money(s.sales) : dash}
          hint={t('admin.analytics.hints.sales')}
        />
        <StatTile label={t('admin.analytics.tiles.orders')} value={s ? String(s.orders) : dash} />
        <StatTile
          label={t('admin.analytics.tiles.averageOrderValue')}
          value={s ? money(s.averageOrderValue) : dash}
        />
        <StatTile
          label={t('admin.analytics.tiles.unitsSold')}
          value={s ? String(s.unitsSold) : dash}
        />
        <StatTile
          label={t('admin.analytics.tiles.refunds')}
          value={s ? money(s.refunds) : dash}
          hint={s ? t('admin.analytics.hints.refundCount', { count: s.refundedOrders }) : null}
        />
        <StatTile
          label={t('admin.analytics.tiles.netSales')}
          value={s ? money(s.netSales) : dash}
        />
        <StatTile
          label={t('admin.analytics.tiles.customers')}
          value={s ? String(s.customers) : dash}
        />
      </div>

      {s?.earnings ? (
        <Panel title={t('admin.analytics.earnings')}>
          <div className="grid gap-3 sm:grid-cols-3">
            <StatTile
              label={t('admin.analytics.tiles.net')}
              value={money(s.earnings.net)}
              hint={t('admin.analytics.hints.net')}
            />
            <StatTile
              label={t('admin.analytics.tiles.commission')}
              value={money(s.earnings.commission)}
              hint={t('admin.analytics.hints.commission')}
            />
            <StatTile
              label={t('admin.analytics.tiles.paidOut')}
              value={money(s.earnings.paidOut)}
            />
          </div>
        </Panel>
      ) : null}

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

      <Panel title={t('admin.analytics.topProducts')}>
        {products.data && products.data.items.length === 0 ? (
          <p className="text-body-s text-text-muted">{t('admin.analytics.empty')}</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('admin.analytics.product')}</TableHead>
                <TableHead className="text-right">{t('admin.analytics.units')}</TableHead>
                <TableHead className="text-right">{t('admin.analytics.tiles.orders')}</TableHead>
                <TableHead className="text-right">{t('admin.analytics.itemSales')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {products.data?.items.map((p) => (
                <TableRow key={p.productId}>
                  <TableCell>{p.name ?? t('admin.analytics.unnamed')}</TableCell>
                  <TableCell className="text-right tabular-nums">{p.units}</TableCell>
                  <TableCell className="text-right tabular-nums">{p.orders}</TableCell>
                  <TableCell className="text-right">
                    <MoneyText money={p.sales} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
    </section>
  );
}
