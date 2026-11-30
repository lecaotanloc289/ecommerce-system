import type { Currency } from '@repo/core';

// CSV exports of the payouts module (transfer batch, tax report). Opened in spreadsheets by
// accountants, so: UTF-8 with a BOM (Excel reads Vietnamese correctly), CRLF lines, every cell
// quoted, and cells starting with a formula character prefixed with `'` (CSV injection — shop
// names and account holders are vendor-controlled). Column names are stable machine keys.

const BOM = String.fromCharCode(0xfeff);
const FORMULA_START = new Set([
  '=',
  '+',
  '-',
  '@',
  String.fromCharCode(9),
  String.fromCharCode(13),
]);

export type CsvValue = string | number | null;

export function csvCell(value: CsvValue): string {
  let text = value === null ? '' : String(value);
  if (typeof value === 'string' && FORMULA_START.has(text.charAt(0))) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function toCsv(header: readonly string[], rows: readonly (readonly CsvValue[])[]): string {
  const lines = [header, ...rows].map((row) => row.map(csvCell).join(','));
  return `${BOM}${lines.join('\r\n')}\r\n`;
}

const FRACTION_DIGITS: Record<Currency, number> = { VND: 0, USD: 2 };

/** Minor units → plain decimal text without grouping (`150000`, `12.50`); integer math only. */
export function decimalAmount(amount: number, currency: Currency): string {
  const digits = FRACTION_DIGITS[currency];
  if (digits === 0) return String(amount);
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  const unit = 10 ** digits;
  return `${sign}${Math.trunc(abs / unit)}.${String(abs % unit).padStart(digits, '0')}`;
}
