import { z } from 'zod';
import { vietnamToday } from '../calendar';
import { CurrencySchema } from '../enums';
import { DomainError } from '../errors';
import { CategoryIdSchema, ProductIdSchema, VendorIdSchema } from '../ids';
import { CatalogLocaleSchema, DEFAULT_CATALOG_LOCALE } from './catalog';
import { MoneySchema, NonNegativeMoneySchema } from './money';

/**
 * Reports (G11, plan 2026-11-30 T11.6). Computed on read from Postgres; every money figure is ONE
 * currency (the `currency` of the response) — VND and USD are never added together. Days are
 * calendar days in `ANALYTICS_TIME_ZONE`, written `YYYY-MM-DD`; a range is inclusive at both ends.
 */
export const ANALYTICS_TIME_ZONE = 'Asia/Ho_Chi_Minh';
/** Range used when the query names neither `from` nor `to` (today and the 29 days before). */
export const ANALYTICS_DEFAULT_RANGE_DAYS = 30;
/** Longest range a report accepts (inclusive day count). */
export const ANALYTICS_MAX_RANGE_DAYS = 366;
export const ANALYTICS_TOP_DEFAULT_LIMIT = 10;
export const ANALYTICS_TOP_MAX_LIMIT = 50;

/** A calendar day `YYYY-MM-DD` (in `ANALYTICS_TIME_ZONE` when it bounds a report). */
export const AnalyticsDateSchema = z.iso.date();
export type AnalyticsDate = z.infer<typeof AnalyticsDateSchema>;

const DAY_MS = 86_400_000;

function dayNumber(date: string): number {
  const ms = Date.parse(`${date}T00:00:00.000Z`);
  if (Number.isNaN(ms)) {
    throw new DomainError('common.error.validation-failed', { field: 'date', value: date });
  }
  return ms / DAY_MS;
}

/** `date` + `days` calendar days (`days` may be negative). */
export function addCalendarDays(date: string, days: number): string {
  return new Date((dayNumber(date) + days) * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `a` to `b` (positive when `b` is later). */
export function calendarDaysBetween(a: string, b: string): number {
  return dayNumber(b) - dayNumber(a);
}

/** Today in Vietnam as `YYYY-MM-DD` (never the device time zone). */
export function vietnamTodayIso(now: Date): string {
  const { year, month, day } = vietnamToday(now);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export interface AnalyticsRange {
  from: string;
  to: string;
}

/**
 * Fills the missing ends of a report range and checks it. Neither end → the last
 * `ANALYTICS_DEFAULT_RANGE_DAYS` days up to today (Vietnam); only `from` → up to today; only
 * `to` → the `ANALYTICS_DEFAULT_RANGE_DAYS` days ending there. `from` after `to`, or more than
 * `ANALYTICS_MAX_RANGE_DAYS` days → 422 `common.error.validation-failed {field, reason}`.
 */
export function resolveAnalyticsRange(
  query: { from?: string | undefined; to?: string | undefined },
  now: Date,
): AnalyticsRange {
  const today = vietnamTodayIso(now);
  const to = query.to ?? today;
  const from = query.from ?? addCalendarDays(to, -(ANALYTICS_DEFAULT_RANGE_DAYS - 1));
  const span = calendarDaysBetween(from, to);
  if (span < 0) {
    throw new DomainError('common.error.validation-failed', { field: 'from', reason: 'after-to' });
  }
  if (span + 1 > ANALYTICS_MAX_RANGE_DAYS) {
    throw new DomainError('common.error.validation-failed', {
      field: 'from',
      reason: 'range-too-long',
      max: ANALYTICS_MAX_RANGE_DAYS,
    });
  }
  return { from, to };
}

/** Every day of the range, oldest first (zero-filled series use it). */
export function analyticsDays(range: AnalyticsRange): string[] {
  const count = calendarDaysBetween(range.from, range.to) + 1;
  return Array.from({ length: Math.max(count, 0) }, (_, i) => addCalendarDays(range.from, i));
}

/** Query of every report: `?from=YYYY-MM-DD&to=YYYY-MM-DD&currency=VND`, all optional. */
export const AnalyticsQuerySchema = z.object({
  from: AnalyticsDateSchema.optional(),
  to: AnalyticsDateSchema.optional(),
  currency: CurrencySchema.optional(),
});
export type AnalyticsQuery = z.infer<typeof AnalyticsQuerySchema>;

/** Query of the "top" reports: range + `limit` (1..50, default 10) + `locale` for names. */
export const AnalyticsTopQuerySchema = AnalyticsQuerySchema.extend({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(ANALYTICS_TOP_MAX_LIMIT)
    .default(ANALYTICS_TOP_DEFAULT_LIMIT),
  locale: CatalogLocaleSchema.default(DEFAULT_CATALOG_LOCALE),
});
export type AnalyticsTopQuery = z.infer<typeof AnalyticsTopQuerySchema>;

/** What a report covers: the resolved range, the time zone of its days and its one currency. */
export const AnalyticsRangeSchema = z.object({
  from: AnalyticsDateSchema,
  to: AnalyticsDateSchema,
  timeZone: z.literal(ANALYTICS_TIME_ZONE),
  currency: CurrencySchema,
});
export type AnalyticsRangeInfo = z.infer<typeof AnalyticsRangeSchema>;

const Count = z.number().int().nonnegative();

/**
 * `GET /v1/platform/analytics/summary`. "Paid sub-orders" = sub-orders that reached PAID (status
 * PAID..COMPLETED or REFUNDED), counted on the day they were placed. Sales value of a sub-order =
 * subtotal + shipping − shop discount (before platform-funded coupons).
 */
export const PlatformAnalyticsSummarySchema = AnalyticsRangeSchema.extend({
  /** Σ sales value of the paid sub-orders placed in the range (refunded ones included). */
  gmv: NonNegativeMoneySchema,
  /** Paid orders placed in the range. */
  orders: Count,
  /** `gmv / orders`, half-up; 0 without orders. */
  averageOrderValue: NonNegativeMoneySchema,
  /** Platform-funded coupons on those sub-orders (the customer paid `gmv − platformDiscount`). */
  platformDiscount: NonNegativeMoneySchema,
  /** Σ sales value of the sub-orders refunded in the range (by refund day, whatever their order day). */
  refunds: NonNegativeMoneySchema,
  refundedSubOrders: Count,
  /** `gmv − refunds` (negative when the range refunds more than it sells). */
  netGmv: MoneySchema,
  /** Commission on the paid sub-orders placed in the range that are not REFUNDED. */
  commission: NonNegativeMoneySchema,
  /** Ledger: Σ `PLATFORM_REVENUE` entries written in the range (commission − platform coupons, at payout). */
  platformRevenue: MoneySchema,
  /** Shops ACTIVE right now (not range-bound). */
  activeVendors: Count,
  /** Shops with at least one paid sub-order placed in the range (this currency). */
  sellingVendors: Count,
  /**
   * Customers whose first paid order on the platform was placed in the range. A platform-wide
   * count, NOT filtered by the report currency (a customer is new once, whatever they paid in).
   */
  newCustomers: Count,
});
export type PlatformAnalyticsSummary = z.infer<typeof PlatformAnalyticsSummarySchema>;

/** One day of `GET /v1/platform/analytics/timeseries` (same definitions as the summary). */
export const PlatformAnalyticsPointSchema = z.object({
  date: AnalyticsDateSchema,
  gmv: NonNegativeMoneySchema,
  orders: Count,
  refunds: NonNegativeMoneySchema,
  platformRevenue: MoneySchema,
});
export type PlatformAnalyticsPoint = z.infer<typeof PlatformAnalyticsPointSchema>;

/** Every day of the range, oldest first, zero-filled. */
export const PlatformAnalyticsTimeseriesSchema = AnalyticsRangeSchema.extend({
  points: z.array(PlatformAnalyticsPointSchema),
});
export type PlatformAnalyticsTimeseries = z.infer<typeof PlatformAnalyticsTimeseriesSchema>;

/** Shops ranked by GMV of the range (gross, refunded sub-orders included; ties by shop id). */
export const PlatformTopVendorSchema = z.object({
  vendorId: VendorIdSchema,
  displayName: z.string(),
  slug: z.string(),
  gmv: NonNegativeMoneySchema,
  /** Paid sub-orders of this shop placed in the range. */
  orders: Count,
});
export type PlatformTopVendor = z.infer<typeof PlatformTopVendorSchema>;

export const PlatformTopVendorsSchema = AnalyticsRangeSchema.extend({
  items: z.array(PlatformTopVendorSchema),
});
export type PlatformTopVendors = z.infer<typeof PlatformTopVendorsSchema>;

/**
 * Categories ranked by item sales (Σ line totals: unit price × quantity, before discounts and
 * shipping) of the paid sub-orders placed in the range. A product in several categories counts in
 * each, so the column does not add up to the GMV.
 */
export const PlatformTopCategorySchema = z.object({
  categoryId: CategoryIdSchema,
  /** Name / slug in the requested locale (vi fallback); null without a translation. */
  name: z.string().nullable(),
  slug: z.string().nullable(),
  itemSales: NonNegativeMoneySchema,
  units: Count,
  /** Paid sub-orders with at least one item of the category. */
  orders: Count,
});
export type PlatformTopCategory = z.infer<typeof PlatformTopCategorySchema>;

export const PlatformTopCategoriesSchema = AnalyticsRangeSchema.extend({
  items: z.array(PlatformTopCategorySchema),
});
export type PlatformTopCategories = z.infer<typeof PlatformTopCategoriesSchema>;

/** `GET /v1/platform/analytics/queues`: exact counts of the work waiting for platform staff. */
export const PlatformQueueCountsSchema = z.object({
  /** Seller applications PENDING review. */
  pendingApplications: Count,
  /** Refunds PENDING at the provider. */
  pendingRefunds: Count,
  /** Sub-orders / duplicate payments whose every refund FAILED (waiting for an admin retry). */
  failedRefunds: Count,
  /**
   * Vendor withdrawals still open (REQUESTED or APPROVED): waiting for a PLATFORM_ADMIN (T11.1).
   * Null for PLATFORM_STAFF — the payouts queue is admin only.
   */
  openWithdrawals: Count.nullable(),
});
export type PlatformQueueCounts = z.infer<typeof PlatformQueueCountsSchema>;

/** Owner-only part of the vendor summary (wallet / payout figures — never shown to staff). */
export const VendorEarningsSchema = z.object({
  /** Commission on the shop's paid sub-orders placed in the range that are not REFUNDED. */
  commission: NonNegativeMoneySchema,
  /** Their net (sales value − commission): what the payouts will bring once released. */
  net: NonNegativeMoneySchema,
  /** Ledger: payouts released to the wallet in the range. */
  paidOut: NonNegativeMoneySchema,
});
export type VendorEarnings = z.infer<typeof VendorEarningsSchema>;

/** `GET /v1/vendor/analytics/summary` — the shop's own paid sub-orders (same definitions as platform). */
export const VendorAnalyticsSummarySchema = AnalyticsRangeSchema.extend({
  /** Σ sales value (subtotal + shipping − shop discount) of the paid sub-orders placed in the range. */
  sales: NonNegativeMoneySchema,
  /** Paid sub-orders placed in the range. */
  orders: Count,
  averageOrderValue: NonNegativeMoneySchema,
  unitsSold: Count,
  /** Distinct customers of those sub-orders. */
  customers: Count,
  /** Σ sales value of the shop's sub-orders refunded in the range (by refund day). */
  refunds: NonNegativeMoneySchema,
  refundedOrders: Count,
  /** `sales − refunds`. */
  netSales: MoneySchema,
  /** `VENDOR_OWNER` only; `null` for staff. */
  earnings: VendorEarningsSchema.nullable(),
});
export type VendorAnalyticsSummary = z.infer<typeof VendorAnalyticsSummarySchema>;

export const VendorAnalyticsPointSchema = z.object({
  date: AnalyticsDateSchema,
  sales: NonNegativeMoneySchema,
  orders: Count,
  refunds: NonNegativeMoneySchema,
});
export type VendorAnalyticsPoint = z.infer<typeof VendorAnalyticsPointSchema>;

export const VendorAnalyticsTimeseriesSchema = AnalyticsRangeSchema.extend({
  points: z.array(VendorAnalyticsPointSchema),
});
export type VendorAnalyticsTimeseries = z.infer<typeof VendorAnalyticsTimeseriesSchema>;

/** The shop's products ranked by item sales (Σ line totals) of the paid sub-orders in the range. */
export const VendorTopProductSchema = z.object({
  productId: ProductIdSchema,
  /** Current name / slug in the requested locale (vi fallback); null without a translation. */
  name: z.string().nullable(),
  slug: z.string().nullable(),
  units: Count,
  sales: NonNegativeMoneySchema,
  orders: Count,
});
export type VendorTopProduct = z.infer<typeof VendorTopProductSchema>;

export const VendorTopProductsSchema = AnalyticsRangeSchema.extend({
  items: z.array(VendorTopProductSchema),
});
export type VendorTopProducts = z.infer<typeof VendorTopProductsSchema>;

/** `GET /v1/vendor/sub-orders/counts`: exact number of the shop's sub-orders per visible status. */
export const VendorSubOrderCountsSchema = z.object({
  PAID: Count,
  PROCESSING: Count,
  SHIPPED: Count,
  DELIVERED: Count,
  COMPLETED: Count,
  REFUNDED: Count,
});
export type VendorSubOrderCounts = z.infer<typeof VendorSubOrderCountsSchema>;
