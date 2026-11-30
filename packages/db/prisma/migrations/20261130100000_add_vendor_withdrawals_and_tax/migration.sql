-- T11.1 (plan 2026-11-30, decisions G2 + G3): vendor bank accounts, withdrawals, tax withholding.
-- Generated with `prisma migrate diff` between schema versions (no drift statements), then the
-- hand-written constraints and the backfill at the end. Additive only.

-- CreateEnum
CREATE TYPE "TaxpayerType" AS ENUM ('HOUSEHOLD', 'INDIVIDUAL', 'COMPANY');

-- CreateEnum
CREATE TYPE "WithdrawalStatus" AS ENUM ('REQUESTED', 'APPROVED', 'PAID', 'REJECTED', 'CANCELLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LedgerAccount" ADD VALUE 'TAX_PAYABLE';
ALTER TYPE "LedgerAccount" ADD VALUE 'PAYOUT_CLEARING';
ALTER TYPE "LedgerAccount" ADD VALUE 'VENDOR_BANK';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "LedgerEntryType" ADD VALUE 'TAX_WITHHOLDING';
ALTER TYPE "LedgerEntryType" ADD VALUE 'WITHDRAWAL';
ALTER TYPE "LedgerEntryType" ADD VALUE 'WITHDRAWAL_REVERSAL';
ALTER TYPE "LedgerEntryType" ADD VALUE 'WITHDRAWAL_PAID';

-- AlterTable (hand-split): existing vendors get NULL = taxpayer type not confirmed yet — the
-- payout job holds their payouts in escrow (nothing withheld, nothing released) until a
-- PLATFORM_ADMIN sets the type, so a COMPANY is never taxed by a guessed default. Only vendors
-- created from now on take the HOUSEHOLD default (G2). Adding the column with the DEFAULT in one
-- statement would fill every existing row with HOUSEHOLD.
ALTER TABLE "vendors" ADD COLUMN     "taxpayer_type" "TaxpayerType";
ALTER TABLE "vendors" ALTER COLUMN   "taxpayer_type" SET DEFAULT 'HOUSEHOLD';

-- AlterTable
ALTER TABLE "ledger_entries" ADD COLUMN     "withdrawal_id" TEXT;

-- AlterTable
ALTER TABLE "platform_settings" ADD COLUMN     "min_withdrawal_amount" BIGINT NOT NULL DEFAULT 100000,
ADD COLUMN     "min_withdrawal_currency" "Currency" NOT NULL DEFAULT 'VND',
ADD COLUMN     "pit_withhold_bps" INTEGER NOT NULL DEFAULT 50,
ADD COLUMN     "vat_withhold_bps" INTEGER NOT NULL DEFAULT 100;

-- CreateTable
CREATE TABLE "vendor_bank_accounts" (
    "vendor_id" TEXT NOT NULL,
    "bank_name" TEXT NOT NULL,
    "account_number" TEXT NOT NULL,
    "account_holder" TEXT NOT NULL,
    "verified_at" TIMESTAMP(3),
    "verified_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_bank_accounts_pkey" PRIMARY KEY ("vendor_id")
);

-- CreateTable
CREATE TABLE "vendor_withdrawals" (
    "id" TEXT NOT NULL,
    "vendor_id" TEXT NOT NULL,
    "status" "WithdrawalStatus" NOT NULL DEFAULT 'REQUESTED',
    "amount" BIGINT NOT NULL,
    "currency" "Currency" NOT NULL,
    "bank_name" TEXT NOT NULL,
    "bank_account_number" TEXT NOT NULL,
    "bank_account_holder" TEXT NOT NULL,
    "requested_by_id" TEXT NOT NULL,
    "approved_by_id" TEXT,
    "approved_at" TIMESTAMP(3),
    "rejected_by_id" TEXT,
    "rejected_at" TIMESTAMP(3),
    "reject_reason" TEXT,
    "paid_by_id" TEXT,
    "paid_at" TIMESTAMP(3),
    "transfer_reference" TEXT,
    "cancelled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "vendor_withdrawals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "vendor_tax_withholdings" (
    "id" TEXT NOT NULL,
    "vendor_id" TEXT NOT NULL,
    "sub_order_id" TEXT NOT NULL,
    "taxpayer_type" "TaxpayerType" NOT NULL,
    "currency" "Currency" NOT NULL,
    "base_amount" BIGINT NOT NULL,
    "vat_bps" INTEGER NOT NULL,
    "pit_bps" INTEGER NOT NULL,
    "vat_amount" BIGINT NOT NULL,
    "pit_amount" BIGINT NOT NULL,
    "txn_group_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_tax_withholdings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "vendor_bank_accounts_verified_by_id_idx" ON "vendor_bank_accounts"("verified_by_id");

-- CreateIndex
CREATE INDEX "vendor_withdrawals_vendor_id_idx" ON "vendor_withdrawals"("vendor_id");

-- CreateIndex
CREATE INDEX "vendor_withdrawals_status_idx" ON "vendor_withdrawals"("status");

-- CreateIndex
CREATE UNIQUE INDEX "vendor_tax_withholdings_sub_order_id_key" ON "vendor_tax_withholdings"("sub_order_id");

-- CreateIndex
CREATE INDEX "vendor_tax_withholdings_created_at_idx" ON "vendor_tax_withholdings"("created_at");

-- CreateIndex
CREATE INDEX "vendor_tax_withholdings_vendor_id_created_at_idx" ON "vendor_tax_withholdings"("vendor_id", "created_at");

-- CreateIndex
CREATE INDEX "ledger_entries_withdrawal_id_idx" ON "ledger_entries"("withdrawal_id");

-- AddForeignKey
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_withdrawal_id_fkey" FOREIGN KEY ("withdrawal_id") REFERENCES "vendor_withdrawals"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_bank_accounts" ADD CONSTRAINT "vendor_bank_accounts_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "vendors"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_bank_accounts" ADD CONSTRAINT "vendor_bank_accounts_verified_by_id_fkey" FOREIGN KEY ("verified_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_withdrawals" ADD CONSTRAINT "vendor_withdrawals_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_withdrawals" ADD CONSTRAINT "vendor_withdrawals_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_withdrawals" ADD CONSTRAINT "vendor_withdrawals_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_withdrawals" ADD CONSTRAINT "vendor_withdrawals_rejected_by_id_fkey" FOREIGN KEY ("rejected_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_withdrawals" ADD CONSTRAINT "vendor_withdrawals_paid_by_id_fkey" FOREIGN KEY ("paid_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_tax_withholdings" ADD CONSTRAINT "vendor_tax_withholdings_vendor_id_fkey" FOREIGN KEY ("vendor_id") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "vendor_tax_withholdings" ADD CONSTRAINT "vendor_tax_withholdings_sub_order_id_fkey" FOREIGN KEY ("sub_order_id") REFERENCES "sub_orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written: at most one open (REQUESTED / APPROVED) withdrawal per vendor (G3). Backstop of
-- the wallet row lock taken by `POST /v1/vendor/withdrawals`; Prisma cannot model a WHERE clause.
CREATE UNIQUE INDEX "vendor_withdrawals_one_open_per_vendor_key"
  ON "vendor_withdrawals"("vendor_id") WHERE "status" IN ('REQUESTED', 'APPROVED');

-- Hand-written CHECKs (never confirm a generated migration that drops them).
ALTER TABLE "vendor_withdrawals"
  ADD CONSTRAINT "vendor_withdrawals_amount_positive_check" CHECK ("amount" > 0);
ALTER TABLE "platform_settings"
  ADD CONSTRAINT "platform_settings_withhold_bps_check"
    CHECK ("vat_withhold_bps" BETWEEN 0 AND 10000 AND "pit_withhold_bps" BETWEEN 0 AND 10000),
  ADD CONSTRAINT "platform_settings_min_withdrawal_check" CHECK ("min_withdrawal_amount" >= 0);
ALTER TABLE "vendor_tax_withholdings"
  ADD CONSTRAINT "vendor_tax_withholdings_amounts_check"
    CHECK ("base_amount" >= 0 AND "vat_amount" >= 0 AND "pit_amount" >= 0);

-- Backfill: every existing vendor gets the bank account of its owner's latest APPROVED
-- application (approval now copies it; older vendors predate that). Unverified unless the
-- application was marked bank-verified. Vendors without an approved application (seeded demo
-- shops) get none and enter one in the portal.
INSERT INTO "vendor_bank_accounts" (
  "vendor_id", "bank_name", "account_number", "account_holder",
  "verified_at", "verified_by_id", "created_at", "updated_at"
)
SELECT DISTINCT ON (v."id")
  v."id",
  a."bank_name",
  a."bank_account_number",
  a."account_holder",
  CASE WHEN a."bank_verified" THEN COALESCE(a."reviewed_at", now() AT TIME ZONE 'UTC') END,
  CASE WHEN a."bank_verified" THEN a."reviewed_by_id" END,
  now() AT TIME ZONE 'UTC',
  now() AT TIME ZONE 'UTC'
FROM "vendors" v
JOIN "vendor_applications" a
  ON a."applicant_id" = v."owner_id" AND a."status" = 'APPROVED'
ORDER BY v."id", a."reviewed_at" DESC NULLS LAST, a."id" DESC;
