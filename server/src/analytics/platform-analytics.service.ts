import { Injectable } from '@nestjs/common';
import {
  analyticsDays,
  type AnalyticsQuery,
  type AnalyticsTopQuery,
  type Currency,
  Money,
  type PlatformAnalyticsSummary,
  PlatformAnalyticsSummarySchema,
  type PlatformAnalyticsTimeseries,
  PlatformAnalyticsTimeseriesSchema,
  type PlatformQueueCounts,
  PlatformQueueCountsSchema,
  type PlatformTopCategories,
  PlatformTopCategoriesSchema,
  type PlatformTopVendors,
  PlatformTopVendorsSchema,
} from '@repo/core';
import { toMoney } from '@repo/db';
import { PrismaService } from '../prisma/prisma.service';
import { AnalyticsCache } from './analytics-cache';
import { analyticsScope, average, rangeInfo, scopeKey } from './analytics-range';
import { AnalyticsRepository, type AnalyticsScope } from './analytics.repository';

/**
 * Platform reports (G11): GMV, orders, refunds, commission revenue (ledger), shops, new customers,
 * rankings, and the exact counts of the staff work queues. Definitions: `AnalyticsRepository`.
 */
@Injectable()
export class PlatformAnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AnalyticsRepository,
    private readonly cache: AnalyticsCache,
  ) {}

  async summary(query: AnalyticsQuery): Promise<PlatformAnalyticsSummary> {
    const scope = await this.scope(query);
    return this.cache.remember(
      `platform-summary:${scopeKey(scope)}`,
      PlatformAnalyticsSummarySchema,
      async () => {
        const { currency } = scope;
        const [sales, refunds, revenue, newCustomers, activeVendors] = await Promise.all([
          this.repo.salesTotals(scope),
          this.repo.refundTotals(scope),
          this.repo.ledgerTotal(scope, 'PLATFORM_REVENUE', null),
          this.repo.newCustomers(scope.range),
          this.prisma.client.vendor.count({ where: { status: 'ACTIVE' } }),
        ]);
        const gmv = toMoney(sales.sales, currency);
        const refunded = toMoney(refunds.refunds, currency);
        return PlatformAnalyticsSummarySchema.parse({
          ...rangeInfo(scope),
          gmv,
          orders: sales.orders,
          averageOrderValue: average(gmv, sales.orders),
          platformDiscount: toMoney(sales.platform_discount, currency),
          refunds: refunded,
          refundedSubOrders: refunds.refunded,
          netGmv: Money.subtract(gmv, refunded),
          commission: toMoney(sales.commission, currency),
          platformRevenue: toMoney(revenue, currency),
          activeVendors,
          sellingVendors: sales.vendors,
          newCustomers,
        });
      },
    );
  }

  async timeseries(query: AnalyticsQuery): Promise<PlatformAnalyticsTimeseries> {
    const scope = await this.scope(query);
    return this.cache.remember(
      `platform-timeseries:${scopeKey(scope)}`,
      PlatformAnalyticsTimeseriesSchema,
      async () => {
        const { currency } = scope;
        const [sales, refunds, revenue] = await Promise.all([
          this.repo.salesByDay(scope),
          this.repo.refundsByDay(scope),
          this.repo.ledgerByDay(scope, 'PLATFORM_REVENUE'),
        ]);
        const salesByDay = new Map(sales.map((row) => [row.day, row]));
        const refundsByDay = new Map(refunds.map((row) => [row.day, row.refunds]));
        const revenueByDay = new Map(revenue.map((row) => [row.day, row.amount]));
        return PlatformAnalyticsTimeseriesSchema.parse({
          ...rangeInfo(scope),
          points: analyticsDays(scope.range).map((date) => ({
            date,
            gmv: toMoney(salesByDay.get(date)?.sales ?? 0n, currency),
            orders: salesByDay.get(date)?.orders ?? 0,
            refunds: toMoney(refundsByDay.get(date) ?? 0n, currency),
            platformRevenue: toMoney(revenueByDay.get(date) ?? 0n, currency),
          })),
        });
      },
    );
  }

  async topVendors(query: AnalyticsTopQuery): Promise<PlatformTopVendors> {
    const scope = await this.scope(query);
    return this.cache.remember(
      `platform-top-vendors:${scopeKey(scope)}:${query.limit}`,
      PlatformTopVendorsSchema,
      async () => {
        const rows = await this.repo.topVendors(scope, query.limit);
        return PlatformTopVendorsSchema.parse({
          ...rangeInfo(scope),
          items: rows.map((row) => ({
            vendorId: row.vendor_id,
            displayName: row.display_name,
            slug: row.slug,
            gmv: toMoney(row.sales, scope.currency),
            orders: row.sub_orders,
          })),
        });
      },
    );
  }

  async topCategories(query: AnalyticsTopQuery): Promise<PlatformTopCategories> {
    const scope = await this.scope(query);
    return this.cache.remember(
      `platform-top-categories:${scopeKey(scope)}:${query.limit}:${query.locale}`,
      PlatformTopCategoriesSchema,
      async () => {
        const rows = await this.repo.topCategories(scope, query.limit, query.locale);
        return PlatformTopCategoriesSchema.parse({
          ...rangeInfo(scope),
          items: rows.map((row) => ({
            categoryId: row.id,
            name: row.name,
            slug: row.slug,
            itemSales: toMoney(row.item_sales, scope.currency),
            units: row.units,
            orders: row.sub_orders,
          })),
        });
      },
    );
  }

  /**
   * Exact counts (indexed `COUNT`s, not cached) — replaces "first 100 of a list" on the dashboard.
   * `openWithdrawals` is counted only for a PLATFORM_ADMIN (the payouts queue is admin only, T11.1);
   * staff get null. The role is re-checked in the DB, as `PlatformRoleGuard` does on the payouts
   * routes, so a demoted admin's still-valid token does not keep the count.
   */
  async queues(caller: { id: string; roles: readonly string[] }): Promise<PlatformQueueCounts> {
    const isAdmin =
      caller.roles.includes('PLATFORM_ADMIN') &&
      (await this.prisma.client.userRole.count({
        where: { userId: caller.id, vendorId: null, role: 'PLATFORM_ADMIN' },
      })) > 0;
    const [pendingApplications, pendingRefunds, failedRefunds, openWithdrawals] = await Promise.all(
      [
        this.prisma.client.vendorApplication.count({ where: { status: 'PENDING' } }),
        this.prisma.client.refund.count({ where: { status: 'PENDING' } }),
        this.repo.failedRefundTargets(),
        isAdmin
          ? this.prisma.client.vendorWithdrawal.count({
              where: { status: { in: ['REQUESTED', 'APPROVED'] } },
            })
          : null,
      ],
    );
    return PlatformQueueCountsSchema.parse({
      pendingApplications,
      pendingRefunds,
      failedRefunds,
      openWithdrawals,
    });
  }

  /** The query's currency, else `PlatformSettings.defaultCurrency` (VND without settings). */
  private async scope(query: AnalyticsQuery): Promise<AnalyticsScope> {
    let currency: Currency | undefined = query.currency;
    if (currency === undefined) {
      const settings = await this.prisma.client.platformSettings.findFirst({
        select: { defaultCurrency: true },
      });
      currency = settings?.defaultCurrency ?? 'VND';
    }
    return analyticsScope(query, currency, null);
  }
}
