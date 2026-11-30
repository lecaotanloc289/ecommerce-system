import { useState, type FormEvent, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { Button, cn, Input } from '@repo/ui';
import { CurrencySchema, type Currency } from '@repo/core';
import { FilterSelect } from '@/components/filter-bar';
import { useT } from '@/i18n/use-locale';
import {
  ANALYTICS_PRESETS,
  type AnalyticsFilter,
  isValidRange,
  presetRange,
} from '@/lib/analytics';

const PRESET_LABEL = {
  7: 'admin.analytics.last7',
  30: 'admin.analytics.last30',
  90: 'admin.analytics.last90',
} as const;

/**
 * Period presets, a custom from / to (Vietnam days, applied on submit), the currency and the CSV
 * export — one row above the charts. `range` is the period on screen.
 */
export function AnalyticsFilterBar({
  range,
  currency,
  onChange,
  onExport,
  exportDisabled,
}: {
  range: { from: string; to: string };
  /** Currency on screen (the report's), `undefined` while loading. */
  currency: Currency | undefined;
  onChange: (next: AnalyticsFilter) => void;
  onExport: () => void;
  exportDisabled: boolean;
}) {
  const t = useT();
  const [from, setFrom] = useState(range.from);
  const [to, setTo] = useState(range.to);
  const [invalid, setInvalid] = useState(false);
  const withCurrency = (next: { from: string; to: string }): AnalyticsFilter =>
    currency === undefined ? next : { ...next, currency };

  function apply(event: FormEvent) {
    event.preventDefault();
    if (!isValidRange(from, to)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onChange(withCurrency({ from, to }));
  }

  return (
    <div className="mb-4 flex flex-col gap-2">
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1">
          <span className="text-body-s text-text-muted">{t('admin.analytics.period')}</span>
          <div
            className="flex flex-wrap gap-1"
            role="group"
            aria-label={t('admin.analytics.period')}
          >
            {ANALYTICS_PRESETS.map((days) => {
              const preset = presetRange(days);
              const selected = preset.from === range.from && preset.to === range.to;
              return (
                <Button
                  key={days}
                  type="button"
                  size="sm"
                  variant={selected ? 'primary' : 'secondary'}
                  aria-pressed={selected}
                  onClick={() => {
                    setFrom(preset.from);
                    setTo(preset.to);
                    setInvalid(false);
                    onChange(withCurrency(preset));
                  }}
                >
                  {t(PRESET_LABEL[days])}
                </Button>
              );
            })}
          </div>
        </div>
        <form onSubmit={apply} className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-body-s text-text-muted">
            {t('admin.analytics.from')}
            <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-body-s text-text-muted">
            {t('admin.analytics.to')}
            <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </label>
          <Button type="submit" variant="secondary">
            {t('admin.analytics.apply')}
          </Button>
        </form>
        <FilterSelect
          label={t('admin.analytics.currency')}
          className="min-w-24"
          value={currency ?? ''}
          onChange={(e) => {
            const parsed = CurrencySchema.safeParse(e.target.value);
            if (parsed.success) onChange({ ...range, currency: parsed.data });
          }}
        >
          {currency === undefined ? <option value="">…</option> : null}
          {CurrencySchema.options.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </FilterSelect>
        <Button type="button" variant="secondary" onClick={onExport} disabled={exportDisabled}>
          <Download aria-hidden className="size-4" />
          {t('admin.analytics.exportCsv')}
        </Button>
      </div>
      {invalid ? (
        <p role="alert" className="text-body-s text-danger-fg">
          {t('admin.analytics.invalidRange')}
        </p>
      ) : null}
    </div>
  );
}

/** One KPI: label, headline value, optional hint line. */
export function StatTile({
  label,
  value,
  hint,
  className,
}: {
  label: string;
  value: string;
  hint?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-col gap-1 rounded-lg border border-border-subtle bg-bg-elevated p-4',
        className,
      )}
    >
      <span className="text-body-s text-text-muted">{label}</span>
      <span className="font-heading text-h5 font-bold tabular-nums text-text-primary">{value}</span>
      {hint ? <span className="text-caption text-text-muted">{hint}</span> : null}
    </div>
  );
}

/** Segmented control picking the one series the chart shows. */
export function MetricTabs<K extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { key: K; label: string }[];
  value: K;
  onChange: (key: K) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1">
      {options.map((option) => (
        <Button
          key={option.key}
          type="button"
          size="sm"
          variant={option.key === value ? 'primary' : 'secondary'}
          aria-pressed={option.key === value}
          onClick={() => onChange(option.key)}
        >
          {option.label}
        </Button>
      ))}
    </div>
  );
}

/** Bordered section with a heading. */
export function Panel({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-lg border border-border-subtle bg-bg-elevated p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-body-l font-semibold">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
