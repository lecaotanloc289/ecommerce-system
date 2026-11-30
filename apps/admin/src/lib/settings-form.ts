import {
  MAX_WITHHOLD_BPS,
  type Currency,
  type PlatformSettings,
  type PlatformSettingsUpdate,
} from '@repo/core';
import { bpsToPercent, percentToBps } from './bps';
import { formatMoneyInput, parseMoneyInput } from './money-input';

/** Mirrors `PlatformSettingsUpdateSchema` in `@repo/core` (the server re-validates). */
export const SETTINGS_BOUNDS = {
  holdPeriodDays: { min: 0, max: 365 },
  refundWindowDays: { min: 0, max: 365 },
  paymentTimeoutMinutes: { min: 5, max: 1440 },
  maxCouponStack: { min: 1, max: 10 },
  // Order SLA windows (T11.2, G5).
  vendorAcceptHours: { min: 1, max: 720 },
  vendorShipHours: { min: 1, max: 720 },
  autoDeliverDays: { min: 1, max: 365 },
} as const;

export type IntegerField = keyof typeof SETTINGS_BOUNDS;

export interface SettingsFormValues {
  /** Percent text, e.g. "2.5" (stored as basis points). */
  commission: string;
  holdPeriodDays: string;
  refundWindowDays: string;
  paymentTimeoutMinutes: string;
  maxCouponStack: string;
  vendorAcceptHours: string;
  vendorShipHours: string;
  autoDeliverDays: string;
  supportedCurrencies: Currency[];
  defaultCurrency: Currency;
  /** Tax withheld at payout (G2), percent text (stored as basis points, at most 10%). */
  vatWithhold: string;
  pitWithhold: string;
  /** Smallest withdrawal (G3): amount text in `minWithdrawalCurrency`. */
  minWithdrawalAmount: string;
  minWithdrawalCurrency: Currency;
}

export type SettingsFieldError =
  | { kind: 'percentInvalid' }
  | { kind: 'range'; min: number; max: number }
  | { kind: 'currenciesRequired' }
  | { kind: 'defaultNotSupported' }
  | { kind: 'withholdInvalid' }
  | { kind: 'amountInvalid' };

export type SettingsFormErrors = Partial<Record<keyof SettingsFormValues, SettingsFieldError>>;

export function settingsToForm(
  settings: Omit<PlatformSettings, 'id' | 'updatedAt'>,
): SettingsFormValues {
  return {
    commission: bpsToPercent(settings.commissionBps),
    holdPeriodDays: String(settings.holdPeriodDays),
    refundWindowDays: String(settings.refundWindowDays),
    paymentTimeoutMinutes: String(settings.paymentTimeoutMinutes),
    maxCouponStack: String(settings.maxCouponStack),
    vendorAcceptHours: String(settings.vendorAcceptHours),
    vendorShipHours: String(settings.vendorShipHours),
    autoDeliverDays: String(settings.autoDeliverDays),
    supportedCurrencies: [...settings.supportedCurrencies],
    defaultCurrency: settings.defaultCurrency,
    vatWithhold: bpsToPercent(settings.vatWithholdBps),
    pitWithhold: bpsToPercent(settings.pitWithholdBps),
    minWithdrawalAmount: formatMoneyInput(
      settings.minWithdrawal.amount,
      settings.minWithdrawal.currency,
    ),
    minWithdrawalCurrency: settings.minWithdrawal.currency,
  };
}

/** Percent text → bps within the withholding bound (0..10%), else null. */
function parseWithhold(text: string): number | null {
  const bps = percentToBps(text);
  return bps !== null && bps <= MAX_WITHHOLD_BPS ? bps : null;
}

function parseInteger(text: string, field: IntegerField): number | SettingsFieldError {
  const { min, max } = SETTINGS_BOUNDS[field];
  const trimmed = text.trim();
  const value = /^\d{1,6}$/.test(trimmed) ? Number(trimmed) : null;
  return value !== null && value >= min && value <= max ? value : { kind: 'range', min, max };
}

export type SettingsValidation =
  | { ok: true; update: PlatformSettingsUpdate }
  | { ok: false; errors: SettingsFormErrors };

/** Client-side validation with the server's bounds; `ok` yields the `PATCH /platform/settings` body. */
export function validateSettingsForm(values: SettingsFormValues): SettingsValidation {
  const errors: SettingsFormErrors = {};

  const commissionBps = percentToBps(values.commission);
  if (commissionBps === null) errors.commission = { kind: 'percentInvalid' };

  const integers: Partial<Record<IntegerField, number>> = {};
  for (const field of Object.keys(SETTINGS_BOUNDS) as IntegerField[]) {
    const parsed = parseInteger(values[field], field);
    if (typeof parsed === 'number') integers[field] = parsed;
    else errors[field] = parsed;
  }

  if (values.supportedCurrencies.length === 0) {
    errors.supportedCurrencies = { kind: 'currenciesRequired' };
  } else if (!values.supportedCurrencies.includes(values.defaultCurrency)) {
    errors.defaultCurrency = { kind: 'defaultNotSupported' };
  }

  const vatWithholdBps = parseWithhold(values.vatWithhold);
  if (vatWithholdBps === null) errors.vatWithhold = { kind: 'withholdInvalid' };
  const pitWithholdBps = parseWithhold(values.pitWithhold);
  if (pitWithholdBps === null) errors.pitWithhold = { kind: 'withholdInvalid' };
  const minWithdrawal = parseMoneyInput(values.minWithdrawalAmount, values.minWithdrawalCurrency);
  if (minWithdrawal === null) errors.minWithdrawalAmount = { kind: 'amountInvalid' };

  if (
    Object.keys(errors).length > 0 ||
    commissionBps === null ||
    vatWithholdBps === null ||
    pitWithholdBps === null ||
    minWithdrawal === null
  ) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    update: {
      commissionBps,
      ...integers,
      supportedCurrencies: values.supportedCurrencies,
      defaultCurrency: values.defaultCurrency,
      vatWithholdBps,
      pitWithholdBps,
      minWithdrawal: { amount: minWithdrawal, currency: values.minWithdrawalCurrency },
    },
  };
}
