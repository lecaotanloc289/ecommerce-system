import { Injectable } from '@nestjs/common';
import {
  analyticsDays,
  type AnalyticsQuery,
  type AnalyticsTopQuery,
  type Currency,
  Money,
  type VendorAnalyticsSummary,
  VendorAnalyticsSummarySchema,
  type VendorAnalyticsTimeseries,
  VendorAnalyticsTimeseriesSchema,
  type VendorEarnings,
  type VendorSubOrderCounts,
  VendorSubOrderCountsSchema,
  VendorSubOrderStatusSchema,
  type VendorTopProducts,
  VendorTopProductsSchema,
} from '@repo/core';
import { toMoney } from '@repo/db';
import { PrismaService } from '../prisma/prisma.service';
import { AnalyticsCache } from './analytics-cache';
import { analyticsScope, average, rangeInfo, scopeKey } from './analytics-range';
import { AnalyticsRepository, type AnalyticsScope } from './analytics.repository';

type VendorScope = AnalyticsScope & { vendorId: string };

/**
 * The shop's own reports (owner + staff). Sales figures are open to staff; wallet / payout figures
 * (`earnings`: commission, net, payouts released) only to a caller who holds `VENDOR_OWNER` on THIS
 * vendor in the DB — JWT roles are not per vendor and may be stale. The vendor always comes from
 * `req.user.vendorId`.
 */
@Injectable()
export class VendorAnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AnalyticsRepository,
    private readonly cache: AnalyticsCache,
  ) {}

  async summary(
    userId: string,
    vendorId: string,
    query: AnalyticsQuery,
  ): Promise<VendorAnalyticsSummary> {
    const [scope, isOwner] = await Promise.all([
      this.scope(vendorId, query),
      this.isOwner(userId, vendorId),
    ]);
    // The viewer kind is part of the key: a staff member must never get an owner's cached copy.
    return this.cache.remember(
      `vendor-summary:${scopeKey(scope)}:${isOwner ? 'owner' : 'staff'}`,
      VendorAnalyticsSummarySchema,
      async () => {
        const { currency } = scope;
        const [sales, refunds, paidOut] = await Promise.all([
          this.repo.salesTotals(scope),
          this.repo.refundTotals(scope),
          isOwner ? this.repo.ledgerTotal(scope, 'VENDOR_WALLET', 'PAYOUT_OUT') : null,
        ]);
        const total = toMoney(sales.sales, currency);
        const refunded = toMoney(refunds.refunds, currency);
        const earnings: VendorEarnings | null =
          paidOut === null
            ? null
            : {
                commission: toMoney(sales.commission, currency),
                net: toMoney(sales.net, currency),
                paidOut: toMoney(paidOut, currency),
              };
        return VendorAnalyticsSummarySchema.parse({
          ...rangeInfo(scope),
          sales: total,
          orders: sales.sub_orders,
          averageOrderValue: average(total, sales.sub_orders),
          unitsSold: sales.units,
          customers: sales.customers,
          refunds: refunded,
          refundedOrders: refunds.refunded,
          netSales: Money.subtract(total, refunded),
          earnings,
        });
      },
    );
  }

  async timeseries(vendorId: string, query: AnalyticsQuery): Promise<VendorAnalyticsTimeseries> {
    const scope = await this.scope(vendorId, query);
    return this.cache.remember(
      `vendor-timeseries:${scopeKey(scope)}`,
      VendorAnalyticsTimeseriesSchema,
      async () => {
        const { currency } = scope;
        const [sales, refunds] = await Promise.all([
          this.repo.salesByDay(scope),
          this.repo.refundsByDay(scope),
        ]);
        const salesByDay = new Map(sales.map((row) => [row.day, row]));
        const refundsByDay = new Map(refunds.map((row) => [row.day, row.refunds]));
        return VendorAnalyticsTimeseriesSchema.parse({
          ...rangeInfo(scope),
          points: analyticsDays(scope.range).map((date) => ({
            date,
            sales: toMoney(salesByDay.get(date)?.sales ?? 0n, currency),
            orders: salesByDay.get(date)?.sub_orders ?? 0,
            refunds: toMoney(refundsByDay.get(date) ?? 0n, currency),
          })),
        });
      },
    );
  }

  async topProducts(vendorId: string, query: AnalyticsTopQuery): Promise<VendorTopProducts> {
    const scope = await this.scope(vendorId, query);
    return this.cache.remember(
      `vendor-top-products:${scopeKey(scope)}:${query.limit}:${query.locale}`,
      VendorTopProductsSchema,
      async () => {
        const rows = await this.repo.topProducts(scope, query.limit, query.locale);
        return VendorTopProductsSchema.parse({
          ...rangeInfo(scope),
          items: rows.map((row) => ({
            productId: row.id,
            name: row.name,
            slug: row.slug,
            units: row.units,
            sales: toMoney(row.item_sales, scope.currency),
            orders: row.sub_orders,
          })),
        });
      },
    );
  }

  /** Exact number of the shop's sub-orders per visible status (not cached: it is the work queue). */
  async subOrderCounts(vendorId: string): Promise<VendorSubOrderCounts> {
    const statuses = VendorSubOrderStatusSchema.options;
    const groups = await this.prisma.client.subOrder.groupBy({
      by: ['status'],
      where: { vendorId, status: { in: [...statuses] } },
      _count: { _all: true },
    });
    const counts = Object.fromEntries(statuses.map((status) => [status, 0]));
    for (const group of groups) counts[group.status] = group._count._all;
    return VendorSubOrderCountsSchema.parse(counts);
  }

  /** The query's currency, else the shop currency (= its wallet currency, VND without a wallet). */
  private async scope(vendorId: string, query: AnalyticsQuery): Promise<VendorScope> {
    let currency: Currency | undefined = query.currency;
    if (currency === undefined) {
      const wallet = await this.prisma.client.wallet.findUnique({
        where: { vendorId },
        select: { balanceCurrency: true },
      });
      currency = wallet?.balanceCurrency ?? 'VND';
    }
    return { ...analyticsScope(query, currency, vendorId), vendorId };
  }

  private async isOwner(userId: string, vendorId: string): Promise<boolean> {
    const count = await this.prisma.client.userRole.count({
      where: { userId, vendorId, role: 'VENDOR_OWNER' },
    });
    return count > 0;
  }
}
