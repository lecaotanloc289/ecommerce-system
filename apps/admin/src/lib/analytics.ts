import { useSearchParams } from 'react-router';
import {
  addCalendarDays,
  AnalyticsDateSchema,
  type Currency,
  CurrencySchema,
  type Money,
  resolveAnalyticsRange,
  vietnamTodayIso,
} from '@repo/core';
import type { AppLocale } from '@repo/i18n';

/** Preset periods of the dashboards, in days ending today (Vietnam). */
export const ANALYTICS_PRESETS = [7, 30, 90] as const;
export type AnalyticsPreset = (typeof ANALYTICS_PRESETS)[number];

export interface AnalyticsFilter {
  from?: string;
  to?: string;
  currency?: Currency;
}

/** `days` days ending today in Vietnam (never the device time zone). */
export function presetRange(days: number, now: Date = new Date()): { from: string; to: string } {
  const to = vietnamTodayIso(now);
  return { from: addCalendarDays(to, -(days - 1)), to };
}

/** True when `from` / `to` form a range the API accepts (same rule as the server). */
export function isValidRange(from: string, to: string): boolean {
  if (!AnalyticsDateSchema.safeParse(from).success || !AnalyticsDateSchema.safeParse(to).success) {
    return false;
  }
  try {
    resolveAnalyticsRange({ from, to }, new Date());
    return true;
  } catch {
    return false;
  }
}

/**
 * The dashboard's period + currency, kept in the URL (`?from=&to=&currency=`) so a view can be
 * shared and survives a reload. Malformed values are ignored (the API then uses its defaults:
 * the last 30 days and the default / shop currency).
 */
export function useAnalyticsFilter() {
  const [params, setParams] = useSearchParams();
  const pick = (key: string) => {
    const parsed = AnalyticsDateSchema.safeParse(params.get(key));
    return parsed.success ? parsed.data : undefined;
  };
  const currency = CurrencySchema.safeParse(params.get('currency'));
  const from = pick('from');
  const to = pick('to');
  const filter: AnalyticsFilter = {
    ...(from !== undefined && { from }),
    ...(to !== undefined && { to }),
    ...(currency.success && { currency: currency.data }),
  };
  const update = (next: AnalyticsFilter) => {
    setParams(
      (current) => {
        const out = new URLSearchParams(current);
        for (const key of ['from', 'to', 'currency'] as const) {
          const value = next[key];
          if (value === undefined) out.delete(key);
          else out.set(key, value);
        }
        return out;
      },
      { replace: true },
    );
  };
  return { filter, update };
}

const FRACTION_DIGITS: Readonly<Record<Currency, number>> = { VND: 0, USD: 2 };

/**
 * Money as a plain decimal string for spreadsheets (`USD 1999` → `19.99`, `VND 150000` →
 * `150000`). Pure string work on the integer minor units — no float ever touches the amount.
 */
export function moneyToDecimal(money: Money): string {
  const digits = FRACTION_DIGITS[money.currency];
  const negative = money.amount < 0;
  const units = String(Math.abs(money.amount));
  if (digits === 0) return `${negative ? '-' : ''}${units}`;
  const padded = units.padStart(digits + 1, '0');
  const whole = padded.slice(0, padded.length - digits);
  return `${negative ? '-' : ''}${whole}.${padded.slice(-digits)}`;
}

/** A plain decimal (`-1.50`, `150000`): left as a number cell, never treated as a formula. */
const DECIMAL = /^-?\d+(\.\d+)?$/;
/** Leading characters a spreadsheet app reads as the start of a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * RFC 4180 CSV: every cell quoted when it holds a comma, quote or line break. A text cell that
 * starts like a formula (`=`, `+`, `-`, `@`, tab, CR) gets a leading `'` so Excel / Sheets show
 * it as text instead of running it (CSV injection); numbers and plain decimals stay numeric.
 */
export function toCsv(rows: readonly (readonly (string | number)[])[]): string {
  const cell = (value: string | number) => {
    let text = String(value);
    if (typeof value === 'string' && !DECIMAL.test(text) && FORMULA_START.test(text)) {
      text = `'${text}`;
    }
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return rows.map((row) => row.map(cell).join(',')).join('\r\n');
}

/** Saves `csv` as a file (UTF-8 BOM so spreadsheet apps read Vietnamese correctly). */
export function downloadCsv(filename: string, csv: string): void {
  const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** A `YYYY-MM-DD` calendar day shown short ("05 Nov" / "05 thg 11"). */
export function formatDay(date: string, locale: AppLocale): string {
  return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
    day: '2-digit',
    month: 'short',
    timeZone: 'UTC',
  }).format(new Date(`${date}T00:00:00.000Z`));
}

/**
 * The period on screen: the URL's `from` + `to` when both form a valid range, else the default
 * (the last 30 days up to today in Vietnam — the API's own default). Always sent explicitly, so
 * the query key names the real period.
 */
export function effectiveRange(filter: AnalyticsFilter, now: Date = new Date()) {
  if (
    filter.from !== undefined &&
    filter.to !== undefined &&
    isValidRange(filter.from, filter.to)
  ) {
    return { from: filter.from, to: filter.to };
  }
  return presetRange(30, now);
}
