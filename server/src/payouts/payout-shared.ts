import {
  DomainError,
  type Currency,
  type LedgerAccount,
  type LedgerEntryType,
  maskAccountNumber,
  type Money,
  type PlatformWithdrawal,
  PlatformWithdrawalSchema,
  type VendorWithdrawal,
  VendorWithdrawalSchema,
} from '@repo/core';
import { assertZeroSum, type Prisma, toDbAmount, toMoney } from '@repo/db';
import { ulid } from 'ulid';

// Shared pieces of the payouts module (plan 2026-11-30 T11.1, G2 / G3).

export type Tx = Prisma.TransactionClient;

/**
 * Re-checks in the DB that the caller owns THIS vendor (staff have no payout access, and a user
 * can own one vendor and staff another). `@Roles('VENDOR_OWNER')` + the membership guard ran
 * already; this closes a stale token.
 */
export async function assertVendorOwner(tx: Tx, userId: string, vendorId: string): Promise<void> {
  const count = await tx.userRole.count({ where: { userId, vendorId, role: 'VENDOR_OWNER' } });
  if (count === 0) throw new DomainError('common.error.forbidden');
}

export interface LockedWallet {
  id: string;
  balanceAmount: bigint;
  balanceCurrency: Currency;
}

/**
 * `SELECT … FROM wallets WHERE vendor_id = $1 FOR UPDATE` — the first lock of every withdrawal
 * write (request, cancel, reject, transfer-failed), so two requests of one shop serialise and a
 * reversal cannot interleave with a request. The payout job credits the same row (after its order lock), so it
 * waits too; no writer takes these two locks in the opposite order.
 */
export async function lockWallet(tx: Tx, vendorId: string): Promise<LockedWallet> {
  const rows = await tx.$queryRaw<LockedWallet[]>`
    SELECT id, balance_amount AS "balanceAmount", balance_currency::text AS "balanceCurrency"
    FROM wallets WHERE vendor_id = ${vendorId} FOR UPDATE`;
  const wallet = rows[0];
  if (!wallet) throw new DomainError('common.error.internal', { reason: 'vendor wallet missing' });
  return wallet;
}

/** Adds `delta` (signed) to the wallet, guarded by currency and a non-negative result. */
export async function moveWallet(tx: Tx, wallet: LockedWallet, delta: Money): Promise<void> {
  const changed = await tx.$executeRaw`
    UPDATE wallets
    SET balance_amount = balance_amount + ${toDbAmount(delta)},
        updated_at = (now() AT TIME ZONE 'UTC')
    WHERE id = ${wallet.id}
      AND balance_currency = ${delta.currency}::"Currency"
      AND balance_amount + ${toDbAmount(delta)} >= 0`;
  if (changed !== 1) {
    throw new DomainError('common.error.internal', { reason: 'wallet changed under the lock' });
  }
}

/** One zero-sum ledger group of a withdrawal: every row carries the vendor and the withdrawal. */
export async function insertWithdrawalLedger(
  tx: Tx,
  postings: readonly { account: LedgerAccount; amount: Money }[],
  entryType: LedgerEntryType,
  vendorId: string,
  withdrawalId: string,
): Promise<void> {
  const txnGroupId = ulid();
  const rows = postings.map((p) => ({
    id: ulid(),
    txnGroupId,
    account: p.account,
    entryType,
    amount: toDbAmount(p.amount),
    currency: p.amount.currency,
    vendorId,
    withdrawalId,
  }));
  assertZeroSum(rows);
  await tx.ledgerEntry.createMany({ data: rows });
}

export const WITHDRAWAL_WITH_VENDOR = {
  include: { vendor: { select: { displayName: true, slug: true } } },
} satisfies Prisma.VendorWithdrawalDefaultArgs;
export type WithdrawalRow = Prisma.VendorWithdrawalGetPayload<object>;
export type WithdrawalRowWithVendor = Prisma.VendorWithdrawalGetPayload<
  typeof WITHDRAWAL_WITH_VENDOR
>;

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** The owner's view: the bank snapshot is masked (the response may be cached by `@Idempotent`). */
export function toVendorWithdrawal(row: WithdrawalRow): VendorWithdrawal {
  return VendorWithdrawalSchema.parse({
    id: row.id,
    vendorId: row.vendorId,
    status: row.status,
    amount: toMoney(row.amount, row.currency),
    bankName: row.bankName,
    bankAccountNumberMasked: maskAccountNumber(row.bankAccountNumber),
    bankAccountHolder: row.bankAccountHolder,
    rejectReason: row.rejectReason,
    transferReference: row.transferReference,
    approvedAt: iso(row.approvedAt),
    rejectedAt: iso(row.rejectedAt),
    paidAt: iso(row.paidAt),
    cancelledAt: iso(row.cancelledAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

/** The platform queue row (still masked; the full number is only in the transfer CSV). */
export function toPlatformWithdrawal(row: WithdrawalRowWithVendor): PlatformWithdrawal {
  return PlatformWithdrawalSchema.parse({
    ...toVendorWithdrawal(row),
    vendorName: row.vendor.displayName,
    vendorSlug: row.vendor.slug,
    requestedById: row.requestedById,
    approvedById: row.approvedById,
    rejectedById: row.rejectedById,
    paidById: row.paidById,
  });
}
