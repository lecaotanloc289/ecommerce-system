import type { LedgerAccount } from '../enums';
import { DomainError } from '../errors';
import * as M from '../money';
import type { Money } from '../schemas/money';

// Ledger groups of a manual vendor withdrawal (plan 2026-11-30 decision G3). The money leaves the
// wallet when the vendor asks (so it cannot be withdrawn twice), waits in PAYOUT_CLEARING while
// the platform transfers it outside the system, then leaves the books to VENDOR_BANK (an external
// counterparty, like CUSTOMER for money coming in). A rejected / cancelled request puts it back.
//
//   request   (WITHDRAWAL)           VENDOR_WALLET −a   PAYOUT_CLEARING +a
//   paid      (WITHDRAWAL_PAID)      PAYOUT_CLEARING −a VENDOR_BANK +a
//   reversal  (WITHDRAWAL_REVERSAL)  PAYOUT_CLEARING −a VENDOR_WALLET +a
//
// Each group sums to zero; Σ VENDOR_WALLET of a vendor stays equal to `Wallet.balance`.

export interface WithdrawalPosting {
  account: Extract<LedgerAccount, 'VENDOR_WALLET' | 'PAYOUT_CLEARING' | 'VENDOR_BANK'>;
  /** Signed: negative = debit out of the account. */
  amount: Money;
}

function move(
  from: WithdrawalPosting['account'],
  to: WithdrawalPosting['account'],
  amount: Money,
): [WithdrawalPosting, WithdrawalPosting] {
  if (M.isNegative(amount) || M.isZero(amount)) {
    throw new DomainError('money.error.invalid-operand', {
      reason: 'withdrawal amount must be positive',
    });
  }
  return [
    { account: from, amount: M.subtract(M.zero(amount.currency), amount) },
    { account: to, amount },
  ];
}

/** Withdrawal requested: `VENDOR_WALLET −a`, `PAYOUT_CLEARING +a` (entry type `WITHDRAWAL`). */
export function withdrawalRequestPostings(amount: Money): [WithdrawalPosting, WithdrawalPosting] {
  return move('VENDOR_WALLET', 'PAYOUT_CLEARING', amount);
}

/** Bank transfer done: `PAYOUT_CLEARING −a`, `VENDOR_BANK +a` (entry type `WITHDRAWAL_PAID`). */
export function withdrawalPaidPostings(amount: Money): [WithdrawalPosting, WithdrawalPosting] {
  return move('PAYOUT_CLEARING', 'VENDOR_BANK', amount);
}

/**
 * Rejected or cancelled before payment: `PAYOUT_CLEARING −a`, `VENDOR_WALLET +a` (entry type
 * `WITHDRAWAL_REVERSAL`) — the mirror of the request group.
 */
export function withdrawalReversalPostings(amount: Money): [WithdrawalPosting, WithdrawalPosting] {
  return move('PAYOUT_CLEARING', 'VENDOR_WALLET', amount);
}
