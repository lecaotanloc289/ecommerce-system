import { useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { TaxWithholdingReportQuerySchema, TaxWithholdingReportSchema } from '@repo/core';
import { formatMoney } from '@repo/i18n';
import {
  Button,
  Input,
  Label,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@repo/ui';
import { api } from '@/auth/session';
import { ErrorAlert } from '@/components/error-alert';
import { FilterBar } from '@/components/filter-bar';
import { PageHeader } from '@/components/page-header';
import { useLocale } from '@/i18n/use-locale';
import { unwrap } from '@/lib/api-error';
import { downloadText } from '@/lib/download';

/** Today and the first day of its month as `YYYY-MM-DD` in Vietnam time (the report's days). */
export function defaultTaxPeriod(now: Date): { from: string; to: string } {
  const vn = new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
  return { from: `${vn.slice(0, 8)}01`, to: vn };
}

/**
 * `/platform/tax` (PLATFORM_ADMIN, T11.1 G2): tax withheld at payout over a period of Vietnam
 * days, per shop + taxpayer type + currency, with totals per currency and a CSV export.
 */
export function TaxPage() {
  const { t, locale } = useLocale();
  const [draft, setDraft] = useState(() => defaultTaxPeriod(new Date()));
  const [period, setPeriod] = useState(draft);
  const [invalid, setInvalid] = useState(false);

  const report = useQuery({
    queryKey: ['platform', 'tax-withholdings', period.from, period.to],
    queryFn: () =>
      unwrap(api.GET('/v1/platform/tax-withholdings', { params: { query: period } })).then((data) =>
        TaxWithholdingReportSchema.parse(data),
      ),
  });
  const exportCsv = useMutation({
    mutationFn: async () => {
      const text = await unwrap(
        api.GET('/v1/platform/tax-withholdings/export', {
          params: { query: period },
          parseAs: 'text',
        }),
      );
      downloadText(`tax-withholdings-${period.from}-${period.to}.csv`, text);
    },
  });

  function apply(event: FormEvent) {
    event.preventDefault();
    if (!TaxWithholdingReportQuerySchema.safeParse(draft).success) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setPeriod(draft);
  }

  return (
    <>
      <PageHeader
        title={t('admin.payouts.tax.nav')}
        description={t('admin.payouts.tax.description')}
      />
      <p className="mb-4 text-body-s text-text-muted">{t('admin.payouts.tax.accountantNote')}</p>
      <form onSubmit={apply} noValidate>
        <FilterBar>
          <div className="flex flex-col gap-1">
            <Label htmlFor="tax-from">{t('admin.payouts.tax.from')}</Label>
            <Input
              id="tax-from"
              type="date"
              value={draft.from}
              onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="tax-to">{t('admin.payouts.tax.to')}</Label>
            <Input
              id="tax-to"
              type="date"
              value={draft.to}
              onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))}
            />
          </div>
          <Button type="submit" variant="secondary">
            {t('admin.payouts.tax.apply')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            loading={exportCsv.isPending}
            onClick={() => exportCsv.mutate()}
          >
            {t('admin.payouts.tax.exportCsv')}
          </Button>
        </FilterBar>
      </form>
      {invalid ? (
        <p role="alert" className="mb-3 text-body-s text-danger-fg">
          {t('admin.payouts.tax.periodInvalid')}
        </p>
      ) : null}
      {report.error ? <ErrorAlert error={report.error} className="mb-3" /> : null}
      {exportCsv.error ? <ErrorAlert error={exportCsv.error} className="mb-3" /> : null}
      {report.data && report.data.rows.length === 0 ? (
        <div className="rounded-lg border border-border-subtle bg-bg-elevated px-6 py-12 text-center text-body-s text-text-muted">
          {t('admin.payouts.tax.empty')}
        </div>
      ) : null}
      {report.data && report.data.rows.length > 0 ? (
        <div className="grid gap-6">
          <div className="rounded-lg border border-border-subtle bg-bg-elevated">
            <Table aria-label={t('admin.payouts.tax.nav')}>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('admin.platform.common.vendor')}</TableHead>
                  <TableHead>{t('admin.payouts.tax.type')}</TableHead>
                  <TableHead className="text-right">{t('admin.payouts.tax.payouts')}</TableHead>
                  <TableHead className="text-right">{t('admin.payouts.tax.base')}</TableHead>
                  <TableHead className="text-right">{t('admin.payouts.tax.vat')}</TableHead>
                  <TableHead className="text-right">{t('admin.payouts.tax.pit')}</TableHead>
                  <TableHead className="text-right">{t('admin.payouts.tax.total')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {report.data.rows.map((row) => (
                  <TableRow key={`${row.vendorId}-${row.taxpayerType}-${row.base.currency}`}>
                    <TableCell>
                      <div className="flex flex-col">
                        <span className="font-medium">{row.vendorName}</span>
                        <span className="text-body-s text-text-muted">{row.vendorSlug}</span>
                      </div>
                    </TableCell>
                    <TableCell>{t(`admin.payouts.taxpayer.${row.taxpayerType}`)}</TableCell>
                    <TableCell className="text-right">{row.payoutCount}</TableCell>
                    <TableCell className="text-right">{formatMoney(row.base, locale)}</TableCell>
                    <TableCell className="text-right">{formatMoney(row.vat, locale)}</TableCell>
                    <TableCell className="text-right">{formatMoney(row.pit, locale)}</TableCell>
                    <TableCell className="text-right font-medium">
                      {formatMoney(row.total, locale)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div>
            <h2 className="mb-2 font-heading text-body-l font-semibold text-text-primary">
              {t('admin.payouts.tax.totals')}
            </h2>
            <ul className="grid gap-1">
              {report.data.totals.map((total) => (
                <li key={total.currency} className="text-body-m">
                  {t('admin.payouts.tax.totalLine', {
                    currency: total.currency,
                    count: total.payoutCount,
                    base: formatMoney(total.base, locale),
                    vat: formatMoney(total.vat, locale),
                    pit: formatMoney(total.pit, locale),
                    total: formatMoney(total.total, locale),
                  })}
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </>
  );
}
