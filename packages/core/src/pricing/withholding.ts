import type { LedgerAccount, TaxpayerType } from '../enums';
import { DomainError } from '../errors';
import * as M from '../money';
import type { Money } from '../schemas/money';

// Tax withheld from a vendor payout (plan 2026-11-30 decision G2, NĐ 117/2025): when the platform
// releases a sub-order's payout to a HOUSEHOLD / INDIVIDUAL vendor it withholds VAT + PIT and pays
// them to the tax authority; a COMPANY declares its own taxes (nothing withheld).
//
// - Base = the goods the vendor sold: `subtotal − vendorDiscount` (vendor-funded coupons lower it,
//   platform coupons do not — the vendor still sold at that price; shipping is excluded).
// - VAT and PIT are computed separately on the same base with `Money.applyBps(…, 'half-even')`:
//   nearest minor unit (đồng / cent), ties to even — the same unbiased mode as the commission (D5).
// - Rates come from `PlatformSettings.vatWithholdBps` / `pitWithholdBps` (bps, 0..10000).
// Both rates and the base rule must be confirmed by the owner's accountant (G2).

/** Taxpayer types whose payouts carry withheld tax (G2): everything but COMPANY. */
export function withholdsTax(taxpayerType: TaxpayerType): boolean {
  return taxpayerType !== 'COMPANY';
}

export interface TaxWithholdingInput {
  taxpayerType: TaxpayerType;
  /** `SubOrder.subtotalAmount`. */
  subtotal: Money;
  /** `SubOrder.discountAmount` — vendor-funded discount. */
  vendorDiscount: Money;
  /** What the payout credits before tax (`subOrderNet`); the tax may never exceed it. */
  net: Money;
  vatBps: number;
  pitBps: number;
}

export interface TaxWithholding {
  base: Money;
  vat: Money;
  pit: Money;
  /** vat + pit — debited from the wallet, credited to TAX_PAYABLE. */
  total: Money;
}

function invalid(reason: string): never {
  throw new DomainError('money.error.invalid-operand', { reason });
}

/**
 * Tax withheld from one sub-order's payout, or `null` for a COMPANY vendor (nothing withheld, no
 * record). A HOUSEHOLD / INDIVIDUAL vendor always gets a result, possibly all zero (small base,
 * 0 bps). Throws `money.error.invalid-operand` for a negative base, rates outside 0..10000 or a
 * total above `net` (the wallet would end up below what the payout credited — fix the data or the
 * rates by hand; the payout job leaves the sub-order in escrow until then).
 */
export function computeTaxWithholding(input: TaxWithholdingInput): TaxWithholding | null {
  if (!withholdsTax(input.taxpayerType)) return null;
  for (const bps of [input.vatBps, input.pitBps]) {
    if (!Number.isInteger(bps) || bps < 0 || bps > M.BPS_DENOMINATOR) {
      invalid('withholding bps must be an integer in 0..10000');
    }
  }
  const base = M.subtract(input.subtotal, input.vendorDiscount);
  if (M.isNegative(base)) invalid('negative withholding base');
  const vat = M.applyBps(base, input.vatBps, 'half-even');
  const pit = M.applyBps(base, input.pitBps, 'half-even');
  const total = M.add(vat, pit);
  if (M.compare(total, input.net) > 0) invalid('withheld tax exceeds the payout net');
  return { base, vat, pit, total };
}

export interface WithholdingPosting {
  account: Extract<LedgerAccount, 'VENDOR_WALLET' | 'TAX_PAYABLE'>;
  /** Signed: negative = debit out of the account. */
  amount: Money;
}

/**
 * Ledger group of the withheld tax (entry type `TAX_WITHHOLDING`), written right after the payout's
 * `PAYOUT_OUT` group: `VENDOR_WALLET −total`, `TAX_PAYABLE +total`. The wallet thus nets
 * `net − total`. Sums to zero; `total` must be > 0 (skip the group when nothing is withheld).
 */
export function taxWithholdingPostings(total: Money): [WithholdingPosting, WithholdingPosting] {
  if (M.isNegative(total) || M.isZero(total)) invalid('withheld tax must be positive');
  return [
    { account: 'VENDOR_WALLET', amount: M.subtract(M.zero(total.currency), total) },
    { account: 'TAX_PAYABLE', amount: total },
  ];
}
