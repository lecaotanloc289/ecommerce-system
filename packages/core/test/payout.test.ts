import { describe, expect, it } from 'vitest';
import {
  BankAccountVerifySchema,
  computePayoutPostings,
  computeTaxWithholding,
  DomainError,
  maskAccountNumber,
  Money,
  PlatformSettingsUpdateSchema,
  PlatformVendorSchema,
  TaxWithholdingReportQuerySchema,
  taxWithholdingPostings,
  VendorBankAccountUpsertSchema,
  WithdrawalCreateSchema,
  WithdrawalMarkPaidSchema,
  WithdrawalTransferFailedSchema,
  withdrawalPaidPostings,
  withdrawalRequestPostings,
  withdrawalReversalPostings,
  withholdsTax,
  type TaxpayerType,
} from '../src';

const vnd = (amount: number) => Money.of(amount, 'VND');
const usd = (amount: number) => Money.of(amount, 'USD');
const sum = (postings: readonly { amount: Money }[]) =>
  postings.reduce((acc, p) => acc + p.amount.amount, 0);

function tax(
  over: Partial<{
    taxpayerType: TaxpayerType;
    subtotal: Money;
    vendorDiscount: Money;
    net: Money;
    vatBps: number;
    pitBps: number;
  }> = {},
) {
  return computeTaxWithholding({
    taxpayerType: 'HOUSEHOLD',
    subtotal: vnd(1_000_000),
    vendorDiscount: vnd(0),
    net: vnd(900_000),
    vatBps: 100,
    pitBps: 50,
    ...over,
  });
}

describe('computeTaxWithholding (G2)', () => {
  it('withholds for HOUSEHOLD and INDIVIDUAL, never for COMPANY', () => {
    expect(withholdsTax('HOUSEHOLD')).toBe(true);
    expect(withholdsTax('INDIVIDUAL')).toBe(true);
    expect(withholdsTax('COMPANY')).toBe(false);
    expect(tax({ taxpayerType: 'COMPANY' })).toBeNull();
    expect(tax({ taxpayerType: 'INDIVIDUAL' })?.total).toEqual(vnd(15_000));
  });

  it('1% VAT + 0.5% PIT on subtotal − vendor discount (shipping and platform coupons excluded)', () => {
    const result = tax({ subtotal: vnd(500_000), vendorDiscount: vnd(100_000) });
    expect(result).toEqual({
      base: vnd(400_000),
      vat: vnd(4_000),
      pit: vnd(2_000),
      total: vnd(6_000),
    });
  });

  it('rounds each tax half-even to the minor unit', () => {
    // 150 × 1% = 1.5 → 2 (tie to even), 150 × 0.5% = 0.75 → 1
    expect(tax({ subtotal: vnd(150), net: vnd(150) })).toMatchObject({ vat: vnd(2), pit: vnd(1) });
    // 250 × 1% = 2.5 → 2 (tie to even), 250 × 0.5% = 1.25 → 1
    expect(tax({ subtotal: vnd(250), net: vnd(250) })).toMatchObject({ vat: vnd(2), pit: vnd(1) });
    // 49 × 1% = 0.49 → 0, 49 × 0.5% = 0.245 → 0: a record with nothing withheld
    expect(tax({ subtotal: vnd(49), net: vnd(49) })).toMatchObject({
      vat: vnd(0),
      pit: vnd(0),
      total: vnd(0),
    });
    // USD cents: 12 345 × 1% = 123.45 → 123, × 0.5% = 61.725 → 62
    expect(tax({ subtotal: usd(12_345), vendorDiscount: usd(0), net: usd(12_000) })).toMatchObject({
      vat: usd(123),
      pit: usd(62),
      total: usd(185),
    });
  });

  it('0 bps withholds nothing; refuses invalid rates, a negative base and tax above net', () => {
    expect(tax({ vatBps: 0, pitBps: 0 })?.total).toEqual(vnd(0));
    expect(() => tax({ vatBps: -1 })).toThrow(DomainError);
    expect(() => tax({ pitBps: 10_001 })).toThrow(DomainError);
    expect(() => tax({ vatBps: 1.5 })).toThrow(DomainError);
    expect(() => tax({ vendorDiscount: vnd(1_000_001) })).toThrow(DomainError);
    // 1.5% of 1 000 000 = 15 000 > net 10 000
    expect(() => tax({ net: vnd(10_000) })).toThrow(DomainError);
    expect(() => tax({ subtotal: usd(100) })).toThrow(DomainError); // currency mismatch
  });
});

describe('taxWithholdingPostings', () => {
  it('moves the total from the wallet to TAX_PAYABLE and sums to zero', () => {
    const postings = taxWithholdingPostings(vnd(6_000));
    expect(postings).toEqual([
      { account: 'VENDOR_WALLET', amount: vnd(-6_000) },
      { account: 'TAX_PAYABLE', amount: vnd(6_000) },
    ]);
    expect(sum(postings)).toBe(0);
  });

  it('refuses zero and negative amounts', () => {
    expect(() => taxWithholdingPostings(vnd(0))).toThrow(DomainError);
    expect(() => taxWithholdingPostings(vnd(-1))).toThrow(DomainError);
  });

  it('payout + withholding: the wallet nets net − tax and both groups are zero-sum', () => {
    const subtotal = vnd(1_000_000);
    const commission = vnd(100_000);
    const payout = computePayoutPostings({
      paid: vnd(1_030_000),
      net: vnd(930_000),
      commission,
      platformDiscount: vnd(0),
    });
    const withheld = tax({ subtotal, net: vnd(930_000) });
    if (!withheld) throw new Error('expected a withholding');
    const taxGroup = taxWithholdingPostings(withheld.total);
    expect(sum(payout)).toBe(0);
    expect(sum(taxGroup)).toBe(0);
    const wallet = [...payout, ...taxGroup]
      .filter((p) => p.account === 'VENDOR_WALLET')
      .reduce((acc, p) => acc + p.amount.amount, 0);
    expect(wallet).toBe(930_000 - 15_000);
  });
});

describe('withdrawal postings (G3)', () => {
  it('request, paid and reversal groups are zero-sum with the right accounts', () => {
    const a = vnd(250_000);
    expect(withdrawalRequestPostings(a)).toEqual([
      { account: 'VENDOR_WALLET', amount: vnd(-250_000) },
      { account: 'PAYOUT_CLEARING', amount: a },
    ]);
    expect(withdrawalPaidPostings(a)).toEqual([
      { account: 'PAYOUT_CLEARING', amount: vnd(-250_000) },
      { account: 'VENDOR_BANK', amount: a },
    ]);
    expect(withdrawalReversalPostings(a)).toEqual([
      { account: 'PAYOUT_CLEARING', amount: vnd(-250_000) },
      { account: 'VENDOR_WALLET', amount: a },
    ]);
    for (const group of [
      withdrawalRequestPostings(a),
      withdrawalPaidPostings(a),
      withdrawalReversalPostings(a),
    ]) {
      expect(sum(group)).toBe(0);
    }
  });

  it('paid clears the clearing account; a reversal restores the wallet', () => {
    const a = usd(1_999);
    const balances = (groups: { account: string; amount: Money }[][]) => {
      const out = new Map<string, number>();
      for (const p of groups.flat())
        out.set(p.account, (out.get(p.account) ?? 0) + p.amount.amount);
      return Object.fromEntries(out);
    };
    expect(balances([withdrawalRequestPostings(a), withdrawalPaidPostings(a)])).toEqual({
      VENDOR_WALLET: -1_999,
      PAYOUT_CLEARING: 0,
      VENDOR_BANK: 1_999,
    });
    expect(balances([withdrawalRequestPostings(a), withdrawalReversalPostings(a)])).toEqual({
      VENDOR_WALLET: 0,
      PAYOUT_CLEARING: 0,
    });
  });

  it('refuses zero and negative amounts', () => {
    expect(() => withdrawalRequestPostings(vnd(0))).toThrow(DomainError);
    expect(() => withdrawalPaidPostings(vnd(-5))).toThrow(DomainError);
    expect(() => withdrawalReversalPostings(vnd(0))).toThrow(DomainError);
  });
});

describe('maskAccountNumber', () => {
  it('keeps the last 4 digits (at most half of a short value)', () => {
    expect(maskAccountNumber('0123456789')).toBe('******6789');
    expect(maskAccountNumber('123456')).toBe('***456');
    expect(maskAccountNumber('1234')).toBe('**34');
  });
});

describe('payout schemas', () => {
  it('withdrawal amount is a positive integer', () => {
    expect(WithdrawalCreateSchema.safeParse({ amount: vnd(100_000) }).success).toBe(true);
    expect(WithdrawalCreateSchema.safeParse({ amount: vnd(0) }).success).toBe(false);
    expect(
      WithdrawalCreateSchema.safeParse({ amount: { amount: 1.5, currency: 'VND' } }).success,
    ).toBe(false);
  });

  it('bank account: digits only (trimmed), required texts', () => {
    const ok = { bankName: 'VCB', accountNumber: ' 0123456789 ', accountHolder: 'NGUYEN VAN A' };
    expect(VendorBankAccountUpsertSchema.parse(ok).accountNumber).toBe('0123456789');
    expect(VendorBankAccountUpsertSchema.safeParse({ ...ok, accountNumber: '12-34' }).success).toBe(
      false,
    );
    expect(VendorBankAccountUpsertSchema.safeParse({ ...ok, accountHolder: ' ' }).success).toBe(
      false,
    );
    expect(BankAccountVerifySchema.safeParse({ updatedAt: 'yesterday' }).success).toBe(false);
  });

  it('mark-paid needs a transfer reference', () => {
    expect(WithdrawalMarkPaidSchema.safeParse({ transferReference: 'FT2611300001' }).success).toBe(
      true,
    );
    expect(WithdrawalMarkPaidSchema.safeParse({ transferReference: '  ' }).success).toBe(false);
  });

  it('transfer-failed needs a reason and the explicit nothing-transferred confirmation', () => {
    const ok = { reason: 'Bank returned the transfer: account closed', nothingTransferred: true };
    expect(WithdrawalTransferFailedSchema.safeParse(ok).success).toBe(true);
    expect(
      WithdrawalTransferFailedSchema.safeParse({ ...ok, nothingTransferred: false }).success,
    ).toBe(false);
    expect(WithdrawalTransferFailedSchema.safeParse({ reason: ok.reason }).success).toBe(false);
    expect(WithdrawalTransferFailedSchema.safeParse({ ...ok, reason: ' ' }).success).toBe(false);
  });

  it('a platform vendor may have no confirmed taxpayer type (null), never an unknown one', () => {
    const vendor = {
      id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      slug: 'lotus-shop',
      displayName: 'Lotus Shop',
      status: 'ACTIVE',
      suspendedReason: null,
      commissionBpsOverride: null,
      ownerId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
      ownerName: 'An',
      ownerEmail: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
      taxpayerType: null,
      bankAccountStatus: 'NONE',
    };
    expect(PlatformVendorSchema.safeParse(vendor).success).toBe(true);
    expect(PlatformVendorSchema.safeParse({ ...vendor, taxpayerType: 'NGO' }).success).toBe(false);
  });

  it('tax report period: ISO dates, from ≤ to, at most 366 days', () => {
    expect(
      TaxWithholdingReportQuerySchema.safeParse({ from: '2026-11-01', to: '2026-11-30' }).success,
    ).toBe(true);
    expect(
      TaxWithholdingReportQuerySchema.safeParse({ from: '2026-12-01', to: '2026-11-30' }).success,
    ).toBe(false);
    // 2025-01-01..2026-01-01 = 366 days (allowed); one more day is not
    expect(
      TaxWithholdingReportQuerySchema.safeParse({ from: '2025-01-01', to: '2026-01-01' }).success,
    ).toBe(true);
    expect(
      TaxWithholdingReportQuerySchema.safeParse({ from: '2025-01-01', to: '2026-01-02' }).success,
    ).toBe(false);
    expect(
      TaxWithholdingReportQuerySchema.safeParse({ from: '2026-02-30', to: '2026-03-01' }).success,
    ).toBe(false);
  });

  it('settings: withholding rates 0..1000 bps, minimum withdrawal non-negative money', () => {
    expect(PlatformSettingsUpdateSchema.safeParse({ vatWithholdBps: 100 }).success).toBe(true);
    expect(PlatformSettingsUpdateSchema.safeParse({ pitWithholdBps: 1_001 }).success).toBe(false);
    expect(
      PlatformSettingsUpdateSchema.safeParse({ minWithdrawal: { amount: 50_000, currency: 'VND' } })
        .success,
    ).toBe(true);
    expect(
      PlatformSettingsUpdateSchema.safeParse({ minWithdrawal: { amount: -1, currency: 'VND' } })
        .success,
    ).toBe(false);
  });
});
