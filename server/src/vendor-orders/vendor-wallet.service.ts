import { Injectable } from '@nestjs/common';
import {
  CurrencySchema,
  DomainError,
  type LedgerEntryPage,
  LedgerEntryPageSchema,
  Money,
  type PageQuery,
  type VendorWallet,
  VendorWalletSchema,
} from '@repo/core';
import { toMoney } from '@repo/db';
import { cursorPageArgs, toPage } from '../common/pagination';
import { PrismaService } from '../prisma/prisma.service';

interface PendingSumRow {
  currency: string;
  subtotal: bigint;
  shipping: bigint;
  discount: bigint;
  commission: bigint;
}

/**
 * Vendor wallet + ledger (T3.3), `VENDOR_OWNER` only. Staff are refused by `@Roles`, and the owner
 * role on THIS vendor is re-checked in the DB (a user can own one vendor and be staff of another).
 */
@Injectable()
export class VendorWalletService {
  constructor(private readonly prisma: PrismaService) {}

  async wallet(userId: string, vendorId: string): Promise<VendorWallet> {
    await this.assertOwner(userId, vendorId);
    // One snapshot for both reads: a payout (balance += net, payoutReleasedAt = now) committing in
    // between must not make the money vanish from both `balance` and `pending`.
    const { wallet, groups } = await this.prisma.client.$transaction(
      async (tx) => ({
        wallet: await tx.wallet.findUnique({ where: { vendorId } }),
        // Pending = paid, not refunded (PAID..COMPLETED) and not paid out yet. Raw SQL with the
        // statuses as literals: only then can the planner prove the partial index
        // `sub_orders_payout_pending_idx` applies and read the in-flight sub-orders instead of the
        // vendor's whole paid-out history (Prisma binds enum values as `CAST($n::text AS …)`,
        // which defeats that proof).
        groups: await tx.$queryRaw<PendingSumRow[]>`
          SELECT currency::text AS currency,
            SUM(subtotal_amount)::bigint AS subtotal, SUM(shipping_amount)::bigint AS shipping,
            SUM(discount_amount)::bigint AS discount, SUM(commission_amount)::bigint AS commission
          FROM sub_orders
          WHERE vendor_id = ${vendorId} AND payout_released_at IS NULL
            AND status IN ('PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'COMPLETED')
          GROUP BY currency`,
      }),
      { isolationLevel: 'RepeatableRead' },
    );
    if (!wallet) throw new DomainError('common.error.not-found');
    // Alphabetical by code (Postgres would order the enum by declaration order).
    groups.sort((a, b) => a.currency.localeCompare(b.currency));
    const pending = groups.map((row) => {
      const currency = CurrencySchema.parse(row.currency);
      const money = (amount: bigint) => toMoney(amount, currency);
      // Σ net_i (D7) = Σ subtotal + Σ shipping − Σ vendorDiscount − Σ commission
      return Money.subtract(
        Money.subtract(Money.add(money(row.subtotal), money(row.shipping)), money(row.discount)),
        money(row.commission),
      );
    });

    return VendorWalletSchema.parse({
      id: wallet.id,
      vendorId: wallet.vendorId,
      balance: toMoney(wallet.balanceAmount, wallet.balanceCurrency),
      pending,
    });
  }

  /** The vendor's own VENDOR_WALLET ledger lines, newest first (escrow/revenue lines never leave). */
  async ledger(userId: string, vendorId: string, query: PageQuery): Promise<LedgerEntryPage> {
    await this.assertOwner(userId, vendorId);
    const args = cursorPageArgs(query, 'desc');
    const rows = await this.prisma.client.ledgerEntry.findMany({
      ...args,
      where: { account: 'VENDOR_WALLET', vendorId, ...args.where },
    });
    const page = toPage(rows, query);
    return LedgerEntryPageSchema.parse({
      items: page.items.map((row) => ({
        id: row.id,
        txnGroupId: row.txnGroupId,
        account: row.account,
        entryType: row.entryType,
        amount: toMoney(row.amount, row.currency),
        orderId: row.orderId,
        subOrderId: row.subOrderId,
        createdAt: row.createdAt.toISOString(),
      })),
      nextCursor: page.nextCursor,
    });
  }

  private async assertOwner(userId: string, vendorId: string): Promise<void> {
    const count = await this.prisma.client.userRole.count({
      where: { userId, vendorId, role: 'VENDOR_OWNER' },
    });
    if (count === 0) throw new DomainError('common.error.forbidden');
  }
}
