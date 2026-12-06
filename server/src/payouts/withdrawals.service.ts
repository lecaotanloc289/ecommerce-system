import { Injectable, Logger } from '@nestjs/common';
import {
  DomainError,
  Money,
  type PlatformWithdrawal,
  type PlatformWithdrawalListQuery,
  type PlatformWithdrawalPage,
  PlatformWithdrawalPageSchema,
  VENDOR_WITHDRAWAL_AGGREGATE_TYPE,
  type VendorWithdrawal,
  VendorWithdrawalEventSchema,
  type VendorWithdrawalListQuery,
  type VendorWithdrawalPage,
  VendorWithdrawalPageSchema,
  type WithdrawalCreate,
  type WithdrawalStatus,
  withdrawalPaidPostings,
  withdrawalRequestPostings,
  withdrawalReversalPostings,
} from '@repo/core';
import { toMoney } from '@repo/db';
import { ulid } from 'ulid';
import { cursorPageArgs, toPage } from '../common/pagination';
import { PrismaService } from '../prisma/prisma.service';
import { assertNotVendorMember, assertPlatformAdmin } from '../platform/platform-admin-guard';
import { assertVendorActive, isUniqueViolation } from '../vendor/vendor-scope';
import { csvDigits, decimalAmount, toCsv } from './csv';
import {
  assertVendorOwner,
  insertWithdrawalLedger,
  lockWallet,
  moveWallet,
  toPlatformWithdrawal,
  toVendorWithdrawal,
  type Tx,
  WITHDRAWAL_WITH_VENDOR,
  type WithdrawalRow,
} from './payout-shared';

const OPEN_STATUSES: readonly WithdrawalStatus[] = ['REQUESTED', 'APPROVED'];
/** Rows in one transfer-batch CSV (the APPROVED queue is small; a cap keeps the response bounded). */
export const WITHDRAWAL_EXPORT_LIMIT = 5_000;

/**
 * Manual withdrawals (decision G3, partly replacing D15 — still no automatic bank transfer). The
 * owner asks for at most the wallet balance; the amount leaves the wallet at once (ledger
 * VENDOR_WALLET → PAYOUT_CLEARING), so it cannot be asked for twice. A PLATFORM_ADMIN approves,
 * transfers outside the platform, then marks it paid with the transfer reference (PAYOUT_CLEARING
 * → VENDOR_BANK); a rejection (admin, while REQUESTED), a failed transfer (admin, APPROVED, with
 * an explicit "nothing was transferred") or a cancellation (owner, while REQUESTED) puts the money
 * back. Locks: wallet row first (request, cancel, reject, transfer-failed), then the withdrawal row.
 */
@Injectable()
export class WithdrawalsService {
  private readonly logger = new Logger(WithdrawalsService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ------------------------------------------------------------------ vendor (owner)

  async listOwn(
    userId: string,
    vendorId: string,
    query: VendorWithdrawalListQuery,
  ): Promise<VendorWithdrawalPage> {
    return this.prisma.client.$transaction(async (tx) => {
      await assertVendorOwner(tx, userId, vendorId);
      const args = cursorPageArgs(query, 'desc');
      const rows = await tx.vendorWithdrawal.findMany({
        ...args,
        where: { vendorId, ...(query.status && { status: query.status }), ...args.where },
      });
      const page = toPage(rows, query);
      return VendorWithdrawalPageSchema.parse({
        items: page.items.map(toVendorWithdrawal),
        nextCursor: page.nextCursor,
      });
    });
  }

  /**
   * One transaction: owner + vendor ACTIVE re-checked → wallet locked → currency = wallet
   * currency (422) → verified bank account (409 missing / not verified) → no open request (409)
   * → ≥ minimum when the wallet is in `minWithdrawalCurrency` (422) → ≤ balance (409) → insert
   * REQUESTED with the bank snapshot → ledger WITHDRAWAL group → wallet −amount. The partial unique
   * index (one open per vendor) is the backstop if the lock were ever bypassed (P2002 → 409).
   */
  async request(
    userId: string,
    vendorId: string,
    input: WithdrawalCreate,
  ): Promise<VendorWithdrawal> {
    const amount = Money.of(input.amount.amount, input.amount.currency);
    try {
      const row = await this.prisma.client.$transaction(async (tx) => {
        await assertVendorOwner(tx, userId, vendorId);
        await assertVendorActive(tx, vendorId);
        const wallet = await lockWallet(tx, vendorId);
        if (wallet.balanceCurrency !== amount.currency) {
          throw new DomainError('common.error.validation-failed', {
            field: 'amount',
            currency: amount.currency,
            expected: wallet.balanceCurrency,
          });
        }
        const bank = await tx.vendorBankAccount.findUnique({ where: { vendorId } });
        if (!bank) throw new DomainError('withdrawal.error.bank-account-missing');
        if (!bank.verifiedAt) throw new DomainError('withdrawal.error.bank-account-not-verified');

        const open = await tx.vendorWithdrawal.findFirst({
          where: { vendorId, status: { in: [...OPEN_STATUSES] } },
          select: { id: true },
        });
        if (open) throw new DomainError('withdrawal.error.open-request-exists', { id: open.id });

        const settings = await tx.platformSettings.findFirst({
          orderBy: { createdAt: 'asc' },
          select: { minWithdrawalAmount: true, minWithdrawalCurrency: true },
        });
        if (!settings)
          throw new DomainError('common.error.internal', { reason: 'settings-missing' });
        if (
          settings.minWithdrawalCurrency === amount.currency &&
          BigInt(amount.amount) < settings.minWithdrawalAmount
        ) {
          throw new DomainError('withdrawal.error.below-minimum', {
            minimum: Number(settings.minWithdrawalAmount),
            currency: settings.minWithdrawalCurrency,
          });
        }
        if (BigInt(amount.amount) > wallet.balanceAmount) {
          throw new DomainError('withdrawal.error.insufficient-balance');
        }

        const created = await tx.vendorWithdrawal.create({
          data: {
            id: ulid(),
            vendorId,
            status: 'REQUESTED',
            amount: BigInt(amount.amount),
            currency: amount.currency,
            bankName: bank.bankName,
            bankAccountNumber: bank.accountNumber,
            bankAccountHolder: bank.accountHolder,
            requestedById: userId,
          },
        });
        await insertWithdrawalLedger(
          tx,
          withdrawalRequestPostings(amount),
          'WITHDRAWAL',
          vendorId,
          created.id,
        );
        await moveWallet(tx, wallet, Money.subtract(Money.zero(amount.currency), amount));
        return created;
      });
      this.logger.log({ userId, vendorId, withdrawalId: row.id }, 'withdrawal requested');
      return toVendorWithdrawal(row);
    } catch (error) {
      if (isUniqueViolation(error)) throw new DomainError('withdrawal.error.open-request-exists');
      throw error;
    }
  }

  /**
   * Owner cancels a REQUESTED withdrawal: the amount goes back to the wallet. Allowed for a
   * suspended shop too (it only returns money to the wallet, which stays frozen for withdrawals).
   */
  async cancel(userId: string, vendorId: string, id: string): Promise<VendorWithdrawal> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      await assertVendorOwner(tx, userId, vendorId);
      const wallet = await lockWallet(tx, vendorId);
      const current = await this.lockWithdrawal(tx, id, vendorId);
      if (current.status !== 'REQUESTED') {
        throw new DomainError('withdrawal.error.invalid-status', { status: current.status });
      }
      return this.reverse(tx, wallet, current, { status: 'CANCELLED', cancelledAt: new Date() });
    });
    this.logger.log({ userId, vendorId, withdrawalId: id }, 'withdrawal cancelled');
    return toVendorWithdrawal(row);
  }

  // ------------------------------------------------------------------ platform (admin)

  async list(query: PlatformWithdrawalListQuery): Promise<PlatformWithdrawalPage> {
    const args = cursorPageArgs(query, 'desc');
    const rows = await this.prisma.client.vendorWithdrawal.findMany({
      ...args,
      where: {
        ...(query.status && { status: query.status }),
        ...(query.vendorId && { vendorId: query.vendorId }),
        ...args.where,
      },
      ...WITHDRAWAL_WITH_VENDOR,
    });
    const page = toPage(rows, query);
    return PlatformWithdrawalPageSchema.parse({
      items: page.items.map(toPlatformWithdrawal),
      nextCursor: page.nextCursor,
    });
  }

  /** REQUESTED → APPROVED (the transfer may now be made). */
  async approve(adminId: string, id: string): Promise<PlatformWithdrawal> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      const vendorId = await this.prepareAdminAction(tx, adminId, id);
      const current = await this.lockWithdrawal(tx, id, vendorId);
      if (current.status !== 'REQUESTED') {
        throw new DomainError('withdrawal.error.invalid-status', { status: current.status });
      }
      return this.update(tx, id, 'REQUESTED', {
        status: 'APPROVED',
        approvedById: adminId,
        approvedAt: new Date(),
      });
    });
    this.logger.log({ adminId, withdrawalId: id }, 'withdrawal approved');
    return this.platformView(row.id);
  }

  /**
   * REQUESTED → REJECTED (+ reason): money back in the wallet, owner emailed. Only before
   * approval: an APPROVED withdrawal is in the transfer CSV and the money may already have left
   * the platform's bank, so reversing it could pay the shop twice (409 invalid-status) — a failed
   * transfer goes through `transferFailed` instead.
   */
  async reject(adminId: string, id: string, reason: string): Promise<PlatformWithdrawal> {
    await this.prisma.client.$transaction(async (tx) => {
      const vendorId = await this.prepareAdminAction(tx, adminId, id);
      const wallet = await lockWallet(tx, vendorId);
      const current = await this.lockWithdrawal(tx, id, vendorId);
      if (current.status !== 'REQUESTED') {
        throw new DomainError('withdrawal.error.invalid-status', { status: current.status });
      }
      await this.reverse(tx, wallet, current, {
        status: 'REJECTED',
        rejectedById: adminId,
        rejectedAt: new Date(),
        rejectReason: reason,
      });
      await this.emit(tx, 'vendor.withdrawal.rejected', id, vendorId);
    });
    this.logger.log({ adminId, withdrawalId: id }, 'withdrawal rejected');
    return this.platformView(id);
  }

  /**
   * APPROVED → REJECTED when the bank transfer failed (bounced, refused, never sent): money back
   * in the wallet (WITHDRAWAL_REVERSAL), owner emailed the reason, the shop may request again.
   * Separate from the pre-approval `reject` on purpose: the admin must state that nothing reached
   * the shop (`nothingTransferred`, enforced by the body schema) — reversing a transfer that went
   * out would pay the shop twice. `approvedAt` / `approvedById` stay set, so the row shows it
   * failed after approval. Same locks as `reject` (wallet, then the withdrawal).
   */
  async transferFailed(adminId: string, id: string, reason: string): Promise<PlatformWithdrawal> {
    await this.prisma.client.$transaction(async (tx) => {
      const vendorId = await this.prepareAdminAction(tx, adminId, id);
      const wallet = await lockWallet(tx, vendorId);
      const current = await this.lockWithdrawal(tx, id, vendorId);
      if (current.status !== 'APPROVED') {
        throw new DomainError('withdrawal.error.invalid-status', { status: current.status });
      }
      await this.reverse(tx, wallet, current, {
        status: 'REJECTED',
        rejectedById: adminId,
        rejectedAt: new Date(),
        rejectReason: reason,
      });
      await this.emit(tx, 'vendor.withdrawal.rejected', id, vendorId);
    });
    this.logger.log({ adminId, withdrawalId: id }, 'withdrawal transfer failed — reversed');
    return this.platformView(id);
  }

  /** APPROVED → PAID with the bank transfer reference: money leaves the books, owner emailed. */
  async markPaid(
    adminId: string,
    id: string,
    transferReference: string,
  ): Promise<PlatformWithdrawal> {
    await this.prisma.client.$transaction(async (tx) => {
      const vendorId = await this.prepareAdminAction(tx, adminId, id);
      const current = await this.lockWithdrawal(tx, id, vendorId);
      if (current.status !== 'APPROVED') {
        throw new DomainError('withdrawal.error.invalid-status', { status: current.status });
      }
      await this.update(tx, id, 'APPROVED', {
        status: 'PAID',
        paidById: adminId,
        paidAt: new Date(),
        transferReference,
      });
      await insertWithdrawalLedger(
        tx,
        withdrawalPaidPostings(toMoney(current.amount, current.currency)),
        'WITHDRAWAL_PAID',
        vendorId,
        id,
      );
      await this.emit(tx, 'vendor.withdrawal.paid', id, vendorId);
    });
    this.logger.log({ adminId, withdrawalId: id }, 'withdrawal marked paid');
    return this.platformView(id);
  }

  /**
   * CSV for the bank transfer batch (admin): full account numbers — the only place besides the
   * verification read where they leave the server. Oldest first. Logged (ids + count only).
   */
  async exportCsv(adminId: string, status: WithdrawalStatus): Promise<string> {
    const rows = await this.prisma.client.vendorWithdrawal.findMany({
      where: { status },
      orderBy: { id: 'asc' },
      take: WITHDRAWAL_EXPORT_LIMIT + 1,
      ...WITHDRAWAL_WITH_VENDOR,
    });
    // Never hand out a silently truncated transfer batch.
    if (rows.length > WITHDRAWAL_EXPORT_LIMIT) {
      throw new DomainError('common.error.validation-failed', {
        reason: 'too-many-rows',
        limit: WITHDRAWAL_EXPORT_LIMIT,
      });
    }
    this.logger.log({ adminId, status, count: rows.length }, 'withdrawals exported');
    return toCsv(
      [
        'withdrawal_id',
        'shop',
        'shop_slug',
        'bank_name',
        'account_number',
        'account_holder',
        'amount',
        'currency',
        'status',
        'requested_at',
        'approved_at',
        'transfer_reference',
      ],
      rows.map((r) => [
        r.id,
        r.vendor.displayName,
        r.vendor.slug,
        r.bankName,
        csvDigits(r.bankAccountNumber),
        r.bankAccountHolder,
        decimalAmount(Number(r.amount), r.currency),
        r.currency,
        r.status,
        r.createdAt.toISOString(),
        r.approvedAt?.toISOString() ?? null,
        r.transferReference,
      ]),
    );
  }

  // ------------------------------------------------------------------ internals

  /**
   * Admin re-check in the DB (a just-demoted admin's token must not move money), the withdrawal's
   * vendor (404 unknown), and separation of duties: an admin who owns / staffs the shop → 403.
   */
  private async prepareAdminAction(tx: Tx, adminId: string, id: string): Promise<string> {
    await assertPlatformAdmin(tx, adminId);
    const found = await tx.vendorWithdrawal.findUnique({
      where: { id },
      select: { vendorId: true },
    });
    if (!found) throw new DomainError('withdrawal.error.not-found');
    await assertNotVendorMember(tx, adminId, found.vendorId);
    return found.vendorId;
  }

  /** `SELECT … FOR UPDATE` on the withdrawal, scoped to the vendor (another shop's id → 404). */
  private async lockWithdrawal(tx: Tx, id: string, vendorId: string): Promise<WithdrawalRow> {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM vendor_withdrawals WHERE id = ${id} AND vendor_id = ${vendorId} FOR UPDATE`;
    if (locked.length === 0) throw new DomainError('withdrawal.error.not-found');
    return tx.vendorWithdrawal.findUniqueOrThrow({ where: { id } });
  }

  /** Conditional update (`WHERE status = from`); 0 rows under the lock is a bug → 409. */
  private async update(
    tx: Tx,
    id: string,
    from: WithdrawalStatus,
    data: Parameters<Tx['vendorWithdrawal']['update']>[0]['data'],
  ): Promise<WithdrawalRow> {
    const changed = await tx.vendorWithdrawal.updateMany({ where: { id, status: from }, data });
    if (changed.count !== 1)
      throw new DomainError('withdrawal.error.invalid-status', { status: from });
    return tx.vendorWithdrawal.findUniqueOrThrow({ where: { id } });
  }

  /** Closes an open withdrawal without paying it: WITHDRAWAL_REVERSAL group + wallet +amount. */
  private async reverse(
    tx: Tx,
    wallet: Awaited<ReturnType<typeof lockWallet>>,
    current: WithdrawalRow,
    data: Parameters<Tx['vendorWithdrawal']['update']>[0]['data'],
  ): Promise<WithdrawalRow> {
    const updated = await this.update(tx, current.id, current.status, data);
    const amount = toMoney(current.amount, current.currency);
    await insertWithdrawalLedger(
      tx,
      withdrawalReversalPostings(amount),
      'WITHDRAWAL_REVERSAL',
      current.vendorId,
      current.id,
    );
    await moveWallet(tx, wallet, amount);
    return updated;
  }

  private async emit(
    tx: Tx,
    eventType: 'vendor.withdrawal.paid' | 'vendor.withdrawal.rejected',
    withdrawalId: string,
    vendorId: string,
  ): Promise<void> {
    await tx.outboxEvent.create({
      data: {
        id: ulid(),
        aggregateType: VENDOR_WITHDRAWAL_AGGREGATE_TYPE,
        aggregateId: withdrawalId,
        eventType,
        payload: VendorWithdrawalEventSchema.parse({ withdrawalId, vendorId }),
      },
    });
  }

  private async platformView(id: string): Promise<PlatformWithdrawal> {
    const row = await this.prisma.client.vendorWithdrawal.findUniqueOrThrow({
      where: { id },
      ...WITHDRAWAL_WITH_VENDOR,
    });
    return toPlatformWithdrawal(row);
  }
}
