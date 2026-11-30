import { Injectable } from '@nestjs/common';
import {
  ANALYTICS_TIME_ZONE,
  type AnalyticsRange,
  type CatalogLocale,
  type Currency,
} from '@repo/core';
import { PrismaService } from '../prisma/prisma.service';

/** What a report covers. `vendorId` null = the whole platform. */
export interface AnalyticsScope {
  range: AnalyticsRange;
  currency: Currency;
  vendorId: string | null;
}

export interface SalesTotalsRow {
  sales: bigint;
  platform_discount: bigint;
  commission: bigint;
  net: bigint;
  sub_orders: number;
  orders: number;
  vendors: number;
  customers: number;
  units: number;
}

export interface RefundTotalsRow {
  refunds: bigint;
  refunded: number;
}

export interface SalesDayRow {
  day: string;
  sales: bigint;
  sub_orders: number;
  orders: number;
}

export interface RefundDayRow {
  day: string;
  refunds: bigint;
}

export interface LedgerDayRow {
  day: string;
  amount: bigint;
}

export interface TopVendorRow {
  vendor_id: string;
  display_name: string;
  slug: string;
  sales: bigint;
  sub_orders: number;
}

export interface TopItemRow {
  id: string;
  name: string | null;
  slug: string | null;
  item_sales: bigint;
  units: number;
  sub_orders: number;
}

/**
 * Compute-on-read report queries (decision G11) over `sub_orders` / `order_items` / `refunds` /
 * `ledger_entries`. No warehouse, no stored aggregates.
 *
 * - **Paid sub-orders** = status PAID, PROCESSING, SHIPPED, DELIVERED, COMPLETED or REFUNDED (every
 *   sub-order that reached PAID; AWAITING_PAYMENT and CANCELLED never count). They are counted on
 *   the day they were **placed** (`sub_orders.created_at`, the checkout time — payment follows
 *   within the payment timeout).
 * - **Sales value** of a sub-order = `subtotal + shipping − shop discount` (what the shop sold it
 *   for; platform coupons are platform-funded and reported apart).
 * - **Refunds** = REFUNDED sub-orders on the day of their first refund row (an admin retry adds a
 *   second row for the same sub-order; late-payment refunds of CANCELLED orders and order-level
 *   duplicate-payment refunds were never sales and are not counted).
 * - **Days** are calendar days in `Asia/Ho_Chi_Minh`: the range bounds and the day buckets are
 *   computed in SQL with the zone name, against the `timestamp(3)` columns that hold UTC.
 * - **Currency:** every query filters on one currency; amounts of different currencies are never
 *   summed.
 *
 * Every query is one `$queryRaw` tagged template (values are bound parameters; optional filters
 * are written `(${x}::text IS NULL OR …)`), like the CRM repository. Sums are cast to `bigint`
 * (Prisma maps them to `BigInt`), counts to `int`.
 */
@Injectable()
export class AnalyticsRepository {
  constructor(private readonly prisma: PrismaService) {}

  private get db() {
    return this.prisma.client;
  }

  async salesTotals(scope: AnalyticsScope): Promise<SalesTotalsRow> {
    const { range, currency, vendorId } = scope;
    const rows = await this.db.$queryRaw<SalesTotalsRow[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      ), s AS (
        SELECT so.id, so.order_id, so.vendor_id, so.status, o.customer_id,
               so.subtotal_amount + so.shipping_amount - so.discount_amount AS sales,
               so.platform_discount_amount, so.commission_amount
        FROM sub_orders so JOIN orders o ON o.id = so.order_id, b
        WHERE so.status IN ('PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'COMPLETED', 'REFUNDED')
          AND so.currency = ${currency}::"Currency"
          AND so.created_at >= b.lo AND so.created_at < b.hi
          AND (${vendorId}::text IS NULL OR so.vendor_id = ${vendorId}::text)
      )
      SELECT COALESCE(SUM(s.sales), 0)::bigint AS sales,
             COALESCE(SUM(s.platform_discount_amount), 0)::bigint AS platform_discount,
             COALESCE(SUM(s.commission_amount) FILTER (WHERE s.status <> 'REFUNDED'), 0)::bigint
               AS commission,
             COALESCE(SUM(s.sales - s.commission_amount) FILTER (WHERE s.status <> 'REFUNDED'), 0)::bigint
               AS net,
             COUNT(*)::int AS sub_orders,
             COUNT(DISTINCT s.order_id)::int AS orders,
             COUNT(DISTINCT s.vendor_id)::int AS vendors,
             COUNT(DISTINCT s.customer_id)::int AS customers,
             COALESCE((SELECT SUM(oi.quantity) FROM order_items oi
                       WHERE oi.sub_order_id IN (SELECT id FROM s)), 0)::int AS units
      FROM s`;
    return first(rows);
  }

  async refundTotals(scope: AnalyticsScope): Promise<RefundTotalsRow> {
    const { range, currency, vendorId } = scope;
    const rows = await this.db.$queryRaw<RefundTotalsRow[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      ), r AS (
        -- The first refund row of each sub-order, found from the rows written in the range
        -- (index refunds(created_at)); a row with an earlier one for the same sub-order is a retry.
        SELECT so.subtotal_amount + so.shipping_amount - so.discount_amount AS sales,
               rf.created_at AS refunded_at
        FROM refunds rf JOIN sub_orders so ON so.id = rf.sub_order_id, b
        WHERE rf.created_at >= b.lo AND rf.created_at < b.hi
          AND NOT EXISTS (
            SELECT 1 FROM refunds e
            WHERE e.sub_order_id = rf.sub_order_id
              AND (e.created_at < rf.created_at OR (e.created_at = rf.created_at AND e.id < rf.id)))
          AND so.status = 'REFUNDED'
          AND so.currency = ${currency}::"Currency"
          AND (${vendorId}::text IS NULL OR so.vendor_id = ${vendorId}::text)
      )
      SELECT COALESCE(SUM(r.sales), 0)::bigint AS refunds, COUNT(*)::int AS refunded
      FROM r`;
    return first(rows);
  }

  /** Σ ledger amounts of `account` (+ `entryType`, `vendorId` when given) written in the range. */
  async ledgerTotal(
    scope: AnalyticsScope,
    account: 'PLATFORM_REVENUE' | 'VENDOR_WALLET',
    entryType: 'PAYOUT_OUT' | null,
  ): Promise<bigint> {
    const { range, currency, vendorId } = scope;
    const rows = await this.db.$queryRaw<{ amount: bigint }[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      )
      SELECT COALESCE(SUM(le.amount), 0)::bigint AS amount
      FROM ledger_entries le, b
      WHERE le.account = ${account}::"LedgerAccount"
        AND le.currency = ${currency}::"Currency"
        AND le.created_at >= b.lo AND le.created_at < b.hi
        AND (${entryType}::text IS NULL OR le.entry_type = ${entryType}::"LedgerEntryType")
        AND (${vendorId}::text IS NULL OR le.vendor_id = ${vendorId}::text)`;
    return first(rows).amount;
  }

  async salesByDay(scope: AnalyticsScope): Promise<SalesDayRow[]> {
    const { range, currency, vendorId } = scope;
    return this.db.$queryRaw<SalesDayRow[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      )
      SELECT to_char((so.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${ANALYTICS_TIME_ZONE}, 'YYYY-MM-DD')
               AS day,
             SUM(so.subtotal_amount + so.shipping_amount - so.discount_amount)::bigint AS sales,
             COUNT(*)::int AS sub_orders,
             COUNT(DISTINCT so.order_id)::int AS orders
      FROM sub_orders so, b
      WHERE so.status IN ('PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'COMPLETED', 'REFUNDED')
        AND so.currency = ${currency}::"Currency"
        AND so.created_at >= b.lo AND so.created_at < b.hi
        AND (${vendorId}::text IS NULL OR so.vendor_id = ${vendorId}::text)
      GROUP BY 1`;
  }

  async refundsByDay(scope: AnalyticsScope): Promise<RefundDayRow[]> {
    const { range, currency, vendorId } = scope;
    return this.db.$queryRaw<RefundDayRow[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      ), r AS (
        -- The first refund row of each sub-order, found from the rows written in the range
        -- (index refunds(created_at)); a row with an earlier one for the same sub-order is a retry.
        SELECT so.subtotal_amount + so.shipping_amount - so.discount_amount AS sales,
               rf.created_at AS refunded_at
        FROM refunds rf JOIN sub_orders so ON so.id = rf.sub_order_id, b
        WHERE rf.created_at >= b.lo AND rf.created_at < b.hi
          AND NOT EXISTS (
            SELECT 1 FROM refunds e
            WHERE e.sub_order_id = rf.sub_order_id
              AND (e.created_at < rf.created_at OR (e.created_at = rf.created_at AND e.id < rf.id)))
          AND so.status = 'REFUNDED'
          AND so.currency = ${currency}::"Currency"
          AND (${vendorId}::text IS NULL OR so.vendor_id = ${vendorId}::text)
      )
      SELECT to_char((r.refunded_at AT TIME ZONE 'UTC') AT TIME ZONE ${ANALYTICS_TIME_ZONE}, 'YYYY-MM-DD')
               AS day,
             SUM(r.sales)::bigint AS refunds
      FROM r
      GROUP BY 1`;
  }

  async ledgerByDay(scope: AnalyticsScope, account: 'PLATFORM_REVENUE'): Promise<LedgerDayRow[]> {
    const { range, currency } = scope;
    return this.db.$queryRaw<LedgerDayRow[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      )
      SELECT to_char((le.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${ANALYTICS_TIME_ZONE}, 'YYYY-MM-DD')
               AS day,
             SUM(le.amount)::bigint AS amount
      FROM ledger_entries le, b
      WHERE le.account = ${account}::"LedgerAccount"
        AND le.currency = ${currency}::"Currency"
        AND le.created_at >= b.lo AND le.created_at < b.hi
      GROUP BY 1`;
  }

  /**
   * Customers whose first paid order on the platform (any currency — a platform-wide count, not
   * money) was placed in the range. Bounded by the range: candidates come from the range's paid
   * orders (index orders(created_at)), and a candidate with an earlier paid order is dropped
   * (index orders(customer_id)).
   */
  async newCustomers(range: AnalyticsRange): Promise<number> {
    const rows = await this.db.$queryRaw<{ customers: number }[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      )
      SELECT COUNT(DISTINCT o.customer_id)::int AS customers
      FROM orders o, b
      WHERE o.status IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'COMPLETED')
        AND o.created_at >= b.lo AND o.created_at < b.hi
        AND NOT EXISTS (
          SELECT 1 FROM orders p
          WHERE p.customer_id = o.customer_id
            AND p.status IN ('PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'COMPLETED')
            AND p.created_at < b.lo)`;
    return first(rows).customers;
  }

  async topVendors(scope: AnalyticsScope, limit: number): Promise<TopVendorRow[]> {
    const { range, currency } = scope;
    return this.db.$queryRaw<TopVendorRow[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      ), t AS (
        SELECT so.vendor_id,
               SUM(so.subtotal_amount + so.shipping_amount - so.discount_amount)::bigint AS sales,
               COUNT(*)::int AS sub_orders
        FROM sub_orders so, b
        WHERE so.status IN ('PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'COMPLETED', 'REFUNDED')
          AND so.currency = ${currency}::"Currency"
          AND so.created_at >= b.lo AND so.created_at < b.hi
        GROUP BY so.vendor_id
      )
      SELECT t.vendor_id, v.display_name, v.slug, t.sales, t.sub_orders
      FROM t JOIN vendors v ON v.id = t.vendor_id
      ORDER BY t.sales DESC, t.vendor_id
      LIMIT ${limit}::int`;
  }

  async topCategories(
    scope: AnalyticsScope,
    limit: number,
    locale: CatalogLocale,
  ): Promise<TopItemRow[]> {
    const { range, currency } = scope;
    const dbLocale = locale.toUpperCase();
    return this.db.$queryRaw<TopItemRow[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      ), t AS (
        SELECT pc.category_id,
               SUM(oi.line_total_amount)::bigint AS item_sales,
               SUM(oi.quantity)::int AS units,
               COUNT(DISTINCT so.id)::int AS sub_orders
        FROM order_items oi
        JOIN sub_orders so ON so.id = oi.sub_order_id
        JOIN product_variants pv ON pv.id = oi.variant_id
        JOIN product_categories pc ON pc.product_id = pv.product_id
        CROSS JOIN b
        WHERE so.status IN ('PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'COMPLETED', 'REFUNDED')
          AND so.currency = ${currency}::"Currency"
          AND so.created_at >= b.lo AND so.created_at < b.hi
        GROUP BY pc.category_id
      )
      SELECT t.category_id AS id,
             COALESCE(own.name, vi.name) AS name,
             COALESCE(own.slug, vi.slug) AS slug,
             t.item_sales, t.units, t.sub_orders
      FROM t
      LEFT JOIN category_translations own
        ON own.category_id = t.category_id AND own.locale = ${dbLocale}::"Locale"
      LEFT JOIN category_translations vi
        ON vi.category_id = t.category_id AND vi.locale = 'VI'
      ORDER BY t.item_sales DESC, t.category_id
      LIMIT ${limit}::int`;
  }

  async topProducts(
    scope: AnalyticsScope & { vendorId: string },
    limit: number,
    locale: CatalogLocale,
  ): Promise<TopItemRow[]> {
    const { range, currency, vendorId } = scope;
    const dbLocale = locale.toUpperCase();
    return this.db.$queryRaw<TopItemRow[]>`
      WITH b AS (
        SELECT ((${range.from}::date)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS lo,
               ((${range.to}::date + 1)::timestamp AT TIME ZONE ${ANALYTICS_TIME_ZONE}) AT TIME ZONE 'UTC' AS hi
      ), t AS (
        SELECT pv.product_id,
               SUM(oi.line_total_amount)::bigint AS item_sales,
               SUM(oi.quantity)::int AS units,
               COUNT(DISTINCT so.id)::int AS sub_orders
        FROM order_items oi
        JOIN sub_orders so ON so.id = oi.sub_order_id
        JOIN product_variants pv ON pv.id = oi.variant_id
        CROSS JOIN b
        WHERE so.vendor_id = ${vendorId}
          AND so.status IN ('PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'COMPLETED', 'REFUNDED')
          AND so.currency = ${currency}::"Currency"
          AND so.created_at >= b.lo AND so.created_at < b.hi
        GROUP BY pv.product_id
      )
      SELECT t.product_id AS id,
             COALESCE(own.name, vi.name) AS name,
             COALESCE(own.slug, vi.slug) AS slug,
             t.item_sales, t.units, t.sub_orders
      FROM t
      LEFT JOIN product_translations own
        ON own.product_id = t.product_id AND own.locale = ${dbLocale}::"Locale"
      LEFT JOIN product_translations vi
        ON vi.product_id = t.product_id AND vi.locale = 'VI'
      ORDER BY t.item_sales DESC, t.product_id
      LIMIT ${limit}::int`;
  }

  /**
   * Refund targets (sub-order, or payment for an order-level refund) whose every refund row
   * FAILED: each one waits for an admin retry. A FAILED row followed by a successful retry is
   * history, not work. Sub-orders and payments are counted apart (two id namespaces), each probe
   * served by refunds(sub_order_id) / refunds(payment_id).
   */
  async failedRefundTargets(): Promise<number> {
    const rows = await this.db.$queryRaw<{ targets: number }[]>`
      SELECT (
        (SELECT COUNT(DISTINCT r.sub_order_id)
         FROM refunds r
         WHERE r.status = 'FAILED' AND r.sub_order_id IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM refunds a
             WHERE a.sub_order_id = r.sub_order_id AND a.status <> 'FAILED'))
        + (SELECT COUNT(DISTINCT r.payment_id)
           FROM refunds r
           WHERE r.status = 'FAILED' AND r.sub_order_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM refunds a
               WHERE a.payment_id = r.payment_id AND a.sub_order_id IS NULL
                 AND a.status <> 'FAILED'))
      )::int AS targets`;
    return first(rows).targets;
  }
}

function first<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error('aggregate query returned no row');
  return row;
}
