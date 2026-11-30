import {
  CouponInputSchema,
  type CouponAdmin,
  type CouponInput,
  type Currency,
  type DiscountType,
} from '@repo/core';
import { bpsToPercent, percentToBps } from './bps';
import { formatMoneyInput, moneyFromInput } from './money-input';

/**
 * Coupon form model (platform console + vendor portal). Text fields stay raw strings; `toInput`
 * turns them into the core `CouponInput` body or per-field error keys. Once a coupon was used the
 * server freezes its value fields (`coupon.error.in-use`), so the form disables them
 * (`frozen`) and sends the stored values back unchanged.
 */
export interface CouponFormState {
  code: string;
  discountType: DiscountType;
  /** PERCENT: percent text (`10`, `12.5`); FIXED: money text in `currency`. */
  value: string;
  currency: Currency;
  minSpend: string;
  maxRedemptions: string;
  perUserLimit: string;
  /** `datetime-local` text (browser time zone). */
  startsAt: string;
  endsAt: string;
  isActive: boolean;
  /**
   * The stored instants and their local rendering: an untouched field sends the exact stored ISO
   * back. `redemptionCount` = uses counted when the form opened (the server refuses a cap below it).
   */
  original: {
    startsAt: string;
    endsAt: string;
    startsLocal: string;
    endsLocal: string;
    redemptionCount: number;
  } | null;
}

export type CouponFormField =
  | 'code'
  | 'value'
  | 'minSpend'
  | 'maxRedemptions'
  | 'perUserLimit'
  | 'startsAt'
  | 'endsAt';

export type CouponFormErrors = Partial<Record<CouponFormField, CouponFormErrorKey>>;

export type CouponFormErrorKey =
  | 'code'
  | 'percent'
  | 'amount'
  | 'minSpend'
  | 'limit'
  | 'belowUsed'
  | 'date'
  | 'window';

/** Fields the server freezes once a coupon has been redeemed. */
export const FROZEN_COUPON_FIELDS = [
  'code',
  'discountType',
  'value',
  'currency',
  'minSpend',
  'startsAt',
] as const;

const pad = (n: number): string => String(n).padStart(2, '0');

/** ISO instant → `datetime-local` text in the browser time zone (minute precision). */
export function isoToLocalInput(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function localInputToIso(value: string): string | null {
  if (value.trim() === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function emptyCouponForm(currency: Currency, now: Date = new Date()): CouponFormState {
  const inAMonth = new Date(now.getTime() + 30 * 86_400_000);
  return {
    code: '',
    discountType: 'PERCENT',
    value: '',
    currency,
    minSpend: '',
    maxRedemptions: '',
    perUserLimit: '',
    startsAt: isoToLocalInput(now.toISOString()),
    endsAt: isoToLocalInput(inAMonth.toISOString()),
    isActive: true,
    original: null,
  };
}

export function couponToForm(coupon: CouponAdmin, fallbackCurrency: Currency): CouponFormState {
  const currency =
    coupon.discountType === 'FIXED'
      ? coupon.discount.currency
      : (coupon.minSpend?.currency ?? fallbackCurrency);
  const startsLocal = isoToLocalInput(coupon.startsAt);
  const endsLocal = isoToLocalInput(coupon.endsAt);
  return {
    code: coupon.code,
    discountType: coupon.discountType,
    value:
      coupon.discountType === 'FIXED'
        ? formatMoneyInput(coupon.discount.amount, currency)
        : bpsToPercent(coupon.discountBps),
    currency,
    minSpend: coupon.minSpend ? formatMoneyInput(coupon.minSpend.amount, currency) : '',
    maxRedemptions: coupon.maxRedemptions === null ? '' : String(coupon.maxRedemptions),
    perUserLimit: coupon.perUserLimit === null ? '' : String(coupon.perUserLimit),
    startsAt: startsLocal,
    endsAt: endsLocal,
    isActive: coupon.isActive,
    original: {
      startsAt: coupon.startsAt,
      endsAt: coupon.endsAt,
      startsLocal,
      endsLocal,
      redemptionCount: coupon.redemptionCount,
    },
  };
}

function limit(text: string): number | null | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return n >= 1 && n <= 1_000_000_000 ? n : undefined;
}

/** Form → `CouponInput` body, or the errors to show (keys of `admin.content.coupons.errors`). */
export function couponFormToInput(
  form: CouponFormState,
): { ok: true; body: CouponInput } | { ok: false; errors: CouponFormErrors } {
  const errors: CouponFormErrors = {};
  const code = form.code.trim().toUpperCase();
  if (!/^\S{1,64}$/.test(code)) errors.code = 'code';

  const bps = form.discountType === 'PERCENT' ? percentToBps(form.value) : null;
  const amount = form.discountType === 'FIXED' ? moneyFromInput(form.value, form.currency) : null;
  if (form.discountType === 'PERCENT' && (bps === null || bps < 1)) errors.value = 'percent';
  if (form.discountType === 'FIXED' && (amount === null || amount.amount <= 0))
    errors.value = 'amount';

  const minSpend =
    form.minSpend.trim() === '' ? null : moneyFromInput(form.minSpend, form.currency);
  if (form.minSpend.trim() !== '' && minSpend === null) errors.minSpend = 'minSpend';

  const maxRedemptions = limit(form.maxRedemptions);
  const perUserLimit = limit(form.perUserLimit);
  if (maxRedemptions === undefined) errors.maxRedemptions = 'limit';
  if (perUserLimit === undefined) errors.perUserLimit = 'limit';

  const original = form.original;
  if (
    typeof maxRedemptions === 'number' &&
    original !== null &&
    maxRedemptions < original.redemptionCount
  ) {
    errors.maxRedemptions = 'belowUsed';
  }
  const startsAt =
    original && form.startsAt === original.startsLocal
      ? original.startsAt
      : localInputToIso(form.startsAt);
  const endsAt =
    original && form.endsAt === original.endsLocal ? original.endsAt : localInputToIso(form.endsAt);
  if (startsAt === null) errors.startsAt = 'date';
  if (endsAt === null) errors.endsAt = 'date';
  if (startsAt !== null && endsAt !== null && Date.parse(endsAt) <= Date.parse(startsAt)) {
    errors.endsAt = 'window';
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const parsed = CouponInputSchema.safeParse({
    code,
    ...(form.discountType === 'PERCENT'
      ? { discountType: 'PERCENT', discountBps: bps }
      : { discountType: 'FIXED', discount: amount }),
    minSpend,
    maxRedemptions,
    perUserLimit,
    startsAt,
    endsAt,
    isActive: form.isActive,
  });
  return parsed.success ? { ok: true, body: parsed.data } : { ok: false, errors: { code: 'code' } };
}
