import { z } from 'zod';
import { CurrencySchema, TaxpayerTypeSchema, WithdrawalStatusSchema } from '../enums';
import { UserIdSchema, VendorIdSchema, VendorWithdrawalIdSchema } from '../ids';
import { PageQuerySchema, PageSchema, SlugSchema } from './common';
import { IsoDateTimeSchema } from './datetime';
import { NonNegativeMoneySchema } from './money';

// Vendor bank account, manual withdrawals and the tax-withholding report (plan 2026-11-30 T11.1,
// decisions G2 / G3). Only VENDOR_OWNER and PLATFORM_ADMIN use them; vendor staff have no payout
// access. Account numbers are masked (`accountNumberMasked`, last 4 visible) in every shape except
// `PlatformVendorBankAccount` (what an admin verifies against) and the transfer CSV.

const requiredText = (max: number) => z.string().trim().min(1).max(max);

/** Bank account number: digits only, 6..24 (same rule as the seller application). */
export const BankAccountNumberSchema = z
  .string()
  .trim()
  .regex(/^[0-9]{6,24}$/, { message: 'Invalid bank account number' });

/**
 * Masks a bank account number for display: all but the last 4 characters become `*` (at most
 * half of a short value stays visible, as for KYC numbers). "0123456789" → "******6789".
 */
export function maskAccountNumber(value: string): string {
  const visible = value.slice(value.length - Math.min(4, Math.floor(value.length / 2)));
  return '*'.repeat(value.length - visible.length) + visible;
}

// ---------------------------------------------------------------- bank account (vendor)

/** Body of `PUT /v1/vendor/bank-account` (owner). Any change clears the verification. */
export const VendorBankAccountUpsertSchema = z.object({
  bankName: requiredText(120),
  accountNumber: BankAccountNumberSchema,
  accountHolder: requiredText(120),
});
export type VendorBankAccountUpsert = z.infer<typeof VendorBankAccountUpsertSchema>;

/** The shop's bank account as its owner sees it (number masked). `verifiedAt` null = unverified. */
export const VendorBankAccountSchema = z.object({
  bankName: z.string(),
  accountNumberMasked: z.string(),
  accountHolder: z.string(),
  verifiedAt: IsoDateTimeSchema.nullable(),
  updatedAt: IsoDateTimeSchema,
});
export type VendorBankAccount = z.infer<typeof VendorBankAccountSchema>;

/** `GET/PUT /v1/vendor/bank-account`: `bankAccount` null until one is entered. */
export const VendorBankAccountResponseSchema = z.object({
  bankAccount: VendorBankAccountSchema.nullable(),
});
export type VendorBankAccountResponse = z.infer<typeof VendorBankAccountResponseSchema>;

// ---------------------------------------------------------------- bank account (platform)

/** Full bank account for verification (`GET /v1/platform/vendors/:id/bank-account`, admin). */
export const PlatformVendorBankAccountSchema = z.object({
  vendorId: VendorIdSchema,
  bankName: z.string(),
  accountNumber: z.string(),
  accountHolder: z.string(),
  verifiedAt: IsoDateTimeSchema.nullable(),
  verifiedById: UserIdSchema.nullable(),
  updatedAt: IsoDateTimeSchema,
});
export type PlatformVendorBankAccount = z.infer<typeof PlatformVendorBankAccountSchema>;

export const PlatformVendorBankAccountResponseSchema = z.object({
  bankAccount: PlatformVendorBankAccountSchema.nullable(),
});
export type PlatformVendorBankAccountResponse = z.infer<
  typeof PlatformVendorBankAccountResponseSchema
>;

/**
 * Body of `POST /v1/platform/vendors/:id/bank-account/verify`: the `updatedAt` of the version the
 * admin checked — if the owner changed the account since, the verify is refused (409
 * `withdrawal.error.bank-account-changed`) instead of verifying details nobody looked at.
 */
export const BankAccountVerifySchema = z.object({ updatedAt: IsoDateTimeSchema });
export type BankAccountVerify = z.infer<typeof BankAccountVerifySchema>;

/** Body of `PUT /v1/platform/vendors/:id/taxpayer-type` (admin). */
export const VendorTaxpayerTypeUpdateSchema = z.object({ taxpayerType: TaxpayerTypeSchema });
export type VendorTaxpayerTypeUpdate = z.infer<typeof VendorTaxpayerTypeUpdateSchema>;

/** Bank account state shown in platform vendor lists. */
export const BankAccountStatusSchema = z.enum(['NONE', 'UNVERIFIED', 'VERIFIED']);
export type BankAccountStatus = z.infer<typeof BankAccountStatusSchema>;

// ---------------------------------------------------------------- withdrawals

/**
 * Body of `POST /v1/vendor/withdrawals` (owner): how much to withdraw, in the wallet currency,
 * at least `PlatformSettings.minWithdrawalAmount` (when the wallet is in `minWithdrawalCurrency`)
 * and at most the wallet balance.
 */
export const WithdrawalCreateSchema = z.object({
  amount: z.object({ amount: z.number().int().positive(), currency: CurrencySchema }),
});
export type WithdrawalCreate = z.infer<typeof WithdrawalCreateSchema>;

/** A withdrawal as its shop's owner sees it (bank snapshot masked). */
export const VendorWithdrawalSchema = z.object({
  id: VendorWithdrawalIdSchema,
  vendorId: VendorIdSchema,
  status: WithdrawalStatusSchema,
  amount: NonNegativeMoneySchema,
  bankName: z.string(),
  bankAccountNumberMasked: z.string(),
  bankAccountHolder: z.string(),
  rejectReason: z.string().nullable(),
  transferReference: z.string().nullable(),
  approvedAt: IsoDateTimeSchema.nullable(),
  rejectedAt: IsoDateTimeSchema.nullable(),
  paidAt: IsoDateTimeSchema.nullable(),
  cancelledAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type VendorWithdrawal = z.infer<typeof VendorWithdrawalSchema>;

export const VendorWithdrawalListQuerySchema = PageQuerySchema.extend({
  status: WithdrawalStatusSchema.optional(),
});
export type VendorWithdrawalListQuery = z.infer<typeof VendorWithdrawalListQuerySchema>;

export const VendorWithdrawalPageSchema = PageSchema(VendorWithdrawalSchema);
export type VendorWithdrawalPage = z.infer<typeof VendorWithdrawalPageSchema>;

/** Platform queue row: the vendor view plus the shop and who acted. */
export const PlatformWithdrawalSchema = VendorWithdrawalSchema.extend({
  vendorName: z.string(),
  vendorSlug: SlugSchema,
  requestedById: UserIdSchema,
  approvedById: UserIdSchema.nullable(),
  rejectedById: UserIdSchema.nullable(),
  paidById: UserIdSchema.nullable(),
});
export type PlatformWithdrawal = z.infer<typeof PlatformWithdrawalSchema>;

/** `GET /v1/platform/withdrawals`: newest first; `status` / `vendorId` filters. */
export const PlatformWithdrawalListQuerySchema = PageQuerySchema.extend({
  status: WithdrawalStatusSchema.optional(),
  vendorId: VendorIdSchema.optional(),
});
export type PlatformWithdrawalListQuery = z.infer<typeof PlatformWithdrawalListQuerySchema>;

export const PlatformWithdrawalPageSchema = PageSchema(PlatformWithdrawalSchema);
export type PlatformWithdrawalPage = z.infer<typeof PlatformWithdrawalPageSchema>;

/** `GET /v1/platform/withdrawals/export` (CSV for the bank transfer batch); default APPROVED. */
export const WithdrawalExportQuerySchema = z.object({
  status: WithdrawalStatusSchema.default('APPROVED'),
});
export type WithdrawalExportQuery = z.infer<typeof WithdrawalExportQuerySchema>;

/** Body of `POST /v1/platform/withdrawals/:id/reject`. */
export const WithdrawalRejectSchema = z.object({ reason: requiredText(500) });
export type WithdrawalReject = z.infer<typeof WithdrawalRejectSchema>;

/**
 * Body of `POST /v1/platform/withdrawals/:id/transfer-failed`: an APPROVED withdrawal whose bank
 * transfer never reached the shop (bounced, refused, never sent) goes back to the wallet. The
 * admin must state that nothing was transferred (`nothingTransferred: true`) — reversing a
 * transfer that did go out would pay the shop twice — and give the reason / bank reference.
 */
export const WithdrawalTransferFailedSchema = z.object({
  reason: requiredText(500),
  nothingTransferred: z.literal(true),
});
export type WithdrawalTransferFailed = z.infer<typeof WithdrawalTransferFailedSchema>;

/** Body of `POST /v1/platform/withdrawals/:id/mark-paid`: the bank transfer reference. */
export const WithdrawalMarkPaidSchema = z.object({ transferReference: requiredText(100) });
export type WithdrawalMarkPaid = z.infer<typeof WithdrawalMarkPaidSchema>;

// ---------------------------------------------------------------- tax withholding report

/** Longest period one report may cover (inclusive days). */
export const TAX_REPORT_MAX_DAYS = 366;

/**
 * `GET /v1/platform/tax-withholdings[/export]?from&to`: calendar days in Vietnam time
 * (Asia/Ho_Chi_Minh), both inclusive, at most `TAX_REPORT_MAX_DAYS`. A payout belongs to the day
 * it was released.
 */
export const TaxWithholdingReportQuerySchema = z
  .object({ from: z.iso.date(), to: z.iso.date() })
  .refine((q) => q.from <= q.to, { message: 'from must not be after to', path: ['from'] })
  .refine((q) => (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 < TAX_REPORT_MAX_DAYS, {
    message: `At most ${TAX_REPORT_MAX_DAYS} days`,
    path: ['to'],
  });
export type TaxWithholdingReportQuery = z.infer<typeof TaxWithholdingReportQuerySchema>;

/**
 * One shop + taxpayer type + currency over the period (a shop whose type changed mid-period has
 * one row per type). `base` = Σ goods value, `vat` / `pit` / `total` = Σ withheld.
 */
export const TaxWithholdingReportRowSchema = z.object({
  vendorId: VendorIdSchema,
  vendorName: z.string(),
  vendorSlug: SlugSchema,
  taxpayerType: TaxpayerTypeSchema,
  payoutCount: z.number().int().nonnegative(),
  base: NonNegativeMoneySchema,
  vat: NonNegativeMoneySchema,
  pit: NonNegativeMoneySchema,
  total: NonNegativeMoneySchema,
});
export type TaxWithholdingReportRow = z.infer<typeof TaxWithholdingReportRowSchema>;

/** Period totals, one per currency (VND and USD are never added together). */
export const TaxWithholdingTotalSchema = z.object({
  currency: CurrencySchema,
  payoutCount: z.number().int().nonnegative(),
  base: NonNegativeMoneySchema,
  vat: NonNegativeMoneySchema,
  pit: NonNegativeMoneySchema,
  total: NonNegativeMoneySchema,
});
export type TaxWithholdingTotal = z.infer<typeof TaxWithholdingTotalSchema>;

export const TaxWithholdingReportSchema = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  rows: z.array(TaxWithholdingReportRowSchema),
  totals: z.array(TaxWithholdingTotalSchema),
});
export type TaxWithholdingReport = z.infer<typeof TaxWithholdingReportSchema>;
