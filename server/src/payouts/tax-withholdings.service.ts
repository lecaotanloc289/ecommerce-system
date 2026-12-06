import { Injectable, Logger } from '@nestjs/common';
import {
  type Currency,
  type TaxWithholdingReport,
  type TaxWithholdingReportQuery,
  TaxWithholdingReportSchema,
} from '@repo/core';
import { toMoney } from '@repo/db';
import { PrismaService } from '../prisma/prisma.service';
import { decimalAmount, toCsv } from './csv';

const DAY_MS = 86_400_000;

/**
 * UTC bounds of a period of Vietnam calendar days (Asia/Ho_Chi_Minh, UTC+7, no DST): from 00:00
 * of `from` (inclusive) to 00:00 of the day after `to` (exclusive).
 */
export function vietnamDayRange(from: string, to: string): { gte: Date; lt: Date } {
  const start = new Date(`${from}T00:00:00+07:00`);
  const end = new Date(new Date(`${to}T00:00:00+07:00`).getTime() + DAY_MS);
  return { gte: start, lt: end };
}

/**
 * Period report of the tax withheld at payout (G2), for the platform's declaration: sums of
 * `vendor_tax_withholdings` (one row per payout of a HOUSEHOLD / INDIVIDUAL shop, dated by the
 * payout) per shop + taxpayer type + currency, and totals per currency (VND and USD never mixed).
 * Computed straight from Postgres (G11). The rates and base rule await the accountant (G2).
 */
@Injectable()
export class TaxWithholdingsService {
  private readonly logger = new Logger(TaxWithholdingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async report(query: TaxWithholdingReportQuery): Promise<TaxWithholdingReport> {
    const groups = await this.prisma.client.vendorTaxWithholding.groupBy({
      by: ['vendorId', 'taxpayerType', 'currency'],
      where: { createdAt: vietnamDayRange(query.from, query.to) },
      _count: { _all: true },
      _sum: { baseAmount: true, vatAmount: true, pitAmount: true },
    });
    const vendors = await this.prisma.client.vendor.findMany({
      where: { id: { in: [...new Set(groups.map((g) => g.vendorId))] } },
      select: { id: true, displayName: true, slug: true },
    });
    const byId = new Map(vendors.map((v) => [v.id, v]));

    const rows = groups.map((g) => {
      const vendor = byId.get(g.vendorId);
      const m = (amount: bigint | null) => toMoney(amount ?? 0n, g.currency);
      const vat = m(g._sum.vatAmount);
      const pit = m(g._sum.pitAmount);
      return {
        vendorId: g.vendorId,
        vendorName: vendor?.displayName ?? g.vendorId,
        vendorSlug: vendor?.slug ?? '',
        taxpayerType: g.taxpayerType,
        payoutCount: g._count._all,
        base: m(g._sum.baseAmount),
        vat,
        pit,
        total: { amount: vat.amount + pit.amount, currency: g.currency },
      };
    });
    rows.sort(
      (a, b) =>
        a.vendorName.localeCompare(b.vendorName) ||
        a.base.currency.localeCompare(b.base.currency) ||
        a.taxpayerType.localeCompare(b.taxpayerType),
    );

    const totals = new Map<
      Currency,
      { payoutCount: number; base: number; vat: number; pit: number }
    >();
    for (const row of rows) {
      const t = totals.get(row.base.currency) ?? { payoutCount: 0, base: 0, vat: 0, pit: 0 };
      totals.set(row.base.currency, {
        payoutCount: t.payoutCount + row.payoutCount,
        base: t.base + row.base.amount,
        vat: t.vat + row.vat.amount,
        pit: t.pit + row.pit.amount,
      });
    }

    return TaxWithholdingReportSchema.parse({
      from: query.from,
      to: query.to,
      rows,
      totals: [...totals]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([currency, t]) => ({
          currency,
          payoutCount: t.payoutCount,
          base: { amount: t.base, currency },
          vat: { amount: t.vat, currency },
          pit: { amount: t.pit, currency },
          total: { amount: t.vat + t.pit, currency },
        })),
    });
  }

  async exportCsv(adminId: string, query: TaxWithholdingReportQuery): Promise<string> {
    const report = await this.report(query);
    this.logger.log({ adminId, from: query.from, to: query.to }, 'tax withholding report exported');
    return toCsv(
      [
        'vendor_id',
        'shop',
        'shop_slug',
        'taxpayer_type',
        'currency',
        'payout_count',
        'base',
        'vat',
        'pit',
        'total',
      ],
      report.rows.map((r) => [
        r.vendorId,
        r.vendorName,
        r.vendorSlug,
        r.taxpayerType,
        r.base.currency,
        r.payoutCount,
        decimalAmount(r.base.amount, r.base.currency),
        decimalAmount(r.vat.amount, r.vat.currency),
        decimalAmount(r.pit.amount, r.pit.currency),
        decimalAmount(r.total.amount, r.total.currency),
      ]),
    );
  }
}
