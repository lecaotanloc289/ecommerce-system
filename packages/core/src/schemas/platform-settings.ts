import { z } from 'zod';
import { CurrencySchema } from '../enums';
import { PlatformSettingsIdSchema } from '../ids';
import { IsoDateTimeSchema } from './datetime';
import { NonNegativeMoneySchema } from './money';

const MAX_BPS = 10_000;
/** Upper bound of one withholding rate an admin may set (10%; G2 defaults are 1% + 0.5%). */
export const MAX_WITHHOLD_BPS = 1_000;
const MAX_DAYS = 365;
const MAX_PAYMENT_TIMEOUT_MINUTES = 24 * 60;
const MAX_COUPON_STACK = 10;
const MAX_CRM_DAYS = 3650;
/** Upper bound of the SLA windows in hours (30 days). */
const MAX_SLA_HOURS = 720;

const crmInt = z.number().int().min(1);
const crmIntBounded = crmInt.max(MAX_CRM_DAYS);

const currenciesSchema = z
  .array(CurrencySchema)
  .min(1)
  .refine((v) => new Set(v).size === v.length, 'Duplicate currency');

/** Settings any client may read (`GET /v1/settings`): what the storefront needs to render. */
export const PlatformSettingsPublicSchema = z.object({
  supportedCurrencies: z.array(CurrencySchema).min(1),
  defaultCurrency: CurrencySchema,
  maxCouponStack: z.number().int().min(1),
});
export type PlatformSettingsPublic = z.infer<typeof PlatformSettingsPublicSchema>;

/** Full settings row for platform admin (`GET /v1/platform/settings`). `commissionBps` is basis points. */
export const PlatformSettingsSchema = z.object({
  id: PlatformSettingsIdSchema,
  commissionBps: z.number().int().min(0).max(MAX_BPS),
  holdPeriodDays: z.number().int().min(0),
  refundWindowDays: z.number().int().min(0),
  maxCouponStack: z.number().int().min(1),
  paymentTimeoutMinutes: z.number().int().min(1),
  supportedCurrencies: z.array(CurrencySchema).min(1),
  defaultCurrency: CurrencySchema,
  crmAtRiskAfterDays: crmInt,
  crmLapsedAfterDays: crmInt,
  crmVipMinOrders: crmInt,
  crmMaxCampaignsPerWeek: crmInt,
  crmMaxMarketingPerCustomerPerWeek: crmInt,
  /** G5: hours a shop has to accept a PAID sub-order before the system refunds it. */
  vendorAcceptHours: z.number().int().min(1),
  /** G5: hours a shop has to ship an accepted sub-order before the system refunds it. */
  vendorShipHours: z.number().int().min(1),
  /** G5: days after SHIPPED before the system marks a sub-order DELIVERED. */
  autoDeliverDays: z.number().int().min(1),
  updatedAt: IsoDateTimeSchema,
  /** Tax withheld at payout from HOUSEHOLD / INDIVIDUAL vendors (G2), bps of the goods value. */
  vatWithholdBps: z.number().int().min(0).max(MAX_BPS),
  pitWithholdBps: z.number().int().min(0).max(MAX_BPS),
  /** Smallest withdrawal (G3); enforced only for wallets in its currency. */
  minWithdrawal: NonNegativeMoneySchema,
});
export type PlatformSettings = z.infer<typeof PlatformSettingsSchema>;

/** Body of `PATCH /v1/platform/settings` (admin only): any subset of the tunables. */
export const PlatformSettingsUpdateSchema = z
  .object({
    commissionBps: z.number().int().min(0).max(MAX_BPS),
    holdPeriodDays: z.number().int().min(0).max(MAX_DAYS),
    refundWindowDays: z.number().int().min(0).max(MAX_DAYS),
    maxCouponStack: z.number().int().min(1).max(MAX_COUPON_STACK),
    paymentTimeoutMinutes: z.number().int().min(5).max(MAX_PAYMENT_TIMEOUT_MINUTES),
    supportedCurrencies: currenciesSchema,
    defaultCurrency: CurrencySchema,
    crmAtRiskAfterDays: crmIntBounded,
    crmLapsedAfterDays: crmIntBounded,
    crmVipMinOrders: crmIntBounded,
    crmMaxCampaignsPerWeek: crmIntBounded,
    crmMaxMarketingPerCustomerPerWeek: crmIntBounded,
    vatWithholdBps: z.number().int().min(0).max(MAX_WITHHOLD_BPS),
    pitWithholdBps: z.number().int().min(0).max(MAX_WITHHOLD_BPS),
    minWithdrawal: NonNegativeMoneySchema,
    vendorAcceptHours: z.number().int().min(1).max(MAX_SLA_HOURS),
    vendorShipHours: z.number().int().min(1).max(MAX_SLA_HOURS),
    autoDeliverDays: z.number().int().min(1).max(MAX_DAYS),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required')
  .refine(
    (v) =>
      v.supportedCurrencies === undefined ||
      v.defaultCurrency === undefined ||
      v.supportedCurrencies.includes(v.defaultCurrency),
    { message: 'defaultCurrency must be a supported currency', path: ['defaultCurrency'] },
  )
  .refine(
    (v) =>
      v.crmAtRiskAfterDays === undefined ||
      v.crmLapsedAfterDays === undefined ||
      v.crmAtRiskAfterDays < v.crmLapsedAfterDays,
    { message: 'crmAtRiskAfterDays must be < crmLapsedAfterDays', path: ['crmAtRiskAfterDays'] },
  );
export type PlatformSettingsUpdate = z.infer<typeof PlatformSettingsUpdateSchema>;
