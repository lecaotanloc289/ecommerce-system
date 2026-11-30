import { Injectable, Logger } from '@nestjs/common';
import {
  type BankAccountVerify,
  DomainError,
  maskAccountNumber,
  type PlatformVendor,
  type PlatformVendorBankAccountResponse,
  PlatformVendorBankAccountResponseSchema,
  type TaxpayerType,
  type VendorBankAccountResponse,
  VendorBankAccountResponseSchema,
  type VendorBankAccountUpsert,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import { PrismaService } from '../prisma/prisma.service';
import { assertNotVendorMember, assertPlatformAdmin } from '../platform/platform-admin-guard';
import { toPlatformVendor, WITH_OWNER } from '../platform/platform-vendors.service';
import { assertVendorActive, isUniqueViolation } from '../vendor/vendor-scope';
import { assertVendorOwner } from './payout-shared';

type BankAccountRow = Prisma.VendorBankAccountGetPayload<object>;

function toVendorView(row: BankAccountRow | null): VendorBankAccountResponse {
  return VendorBankAccountResponseSchema.parse({
    bankAccount: row && {
      bankName: row.bankName,
      accountNumberMasked: maskAccountNumber(row.accountNumber),
      accountHolder: row.accountHolder,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    },
  });
}

/**
 * Payout bank accounts (G3) and the vendor's taxpayer type (G2). The owner enters / changes the
 * account (any change clears the verification); a PLATFORM_ADMIN reads the full number, verifies
 * exactly the version they looked at, and sets the taxpayer type. Account numbers are never logged.
 */
@Injectable()
export class BankAccountsService {
  private readonly logger = new Logger(BankAccountsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Owner view (number masked); `bankAccount` null until one is entered. */
  async getOwn(userId: string, vendorId: string): Promise<VendorBankAccountResponse> {
    return this.prisma.client.$transaction(async (tx) => {
      await assertVendorOwner(tx, userId, vendorId);
      return toVendorView(await tx.vendorBankAccount.findUnique({ where: { vendorId } }));
    });
  }

  /**
   * Create or replace the shop's bank account. Unchanged details keep the verification (a retry
   * or a re-save must not cost the shop its verified status); any difference stores the new
   * details unverified. The row is locked so the compare and the write see the same version.
   */
  async upsertOwn(
    userId: string,
    vendorId: string,
    input: VendorBankAccountUpsert,
  ): Promise<VendorBankAccountResponse> {
    try {
      const row = await this.prisma.client.$transaction(async (tx) => {
        await assertVendorOwner(tx, userId, vendorId);
        await assertVendorActive(tx, vendorId);
        await tx.$queryRaw`SELECT 1 FROM vendor_bank_accounts WHERE vendor_id = ${vendorId} FOR UPDATE`;
        const current = await tx.vendorBankAccount.findUnique({ where: { vendorId } });
        if (
          current &&
          current.bankName === input.bankName &&
          current.accountNumber === input.accountNumber &&
          current.accountHolder === input.accountHolder
        ) {
          return current;
        }
        const details = {
          bankName: input.bankName,
          accountNumber: input.accountNumber,
          accountHolder: input.accountHolder,
          verifiedAt: null,
          verifiedById: null,
        };
        return current
          ? tx.vendorBankAccount.update({ where: { vendorId }, data: details })
          : tx.vendorBankAccount.create({ data: { vendorId, ...details } });
      });
      this.logger.log({ userId, vendorId }, 'vendor bank account saved');
      return toVendorView(row);
    } catch (error) {
      // Two concurrent first saves: the loser hits the primary key.
      if (isUniqueViolation(error)) throw new DomainError('common.error.conflict');
      throw error;
    }
  }

  /** Full details for verification (admin). The read is logged (ids only). */
  async getForPlatform(
    adminId: string,
    vendorId: string,
  ): Promise<PlatformVendorBankAccountResponse> {
    const vendor = await this.prisma.client.vendor.findUnique({
      where: { id: vendorId },
      select: { id: true, bankAccount: true },
    });
    if (!vendor) throw new DomainError('vendor.error.not-found', { id: vendorId });
    this.logger.log({ adminId, vendorId }, 'vendor bank account viewed');
    const row = vendor.bankAccount;
    return PlatformVendorBankAccountResponseSchema.parse({
      bankAccount: row && {
        vendorId: row.vendorId,
        bankName: row.bankName,
        accountNumber: row.accountNumber,
        accountHolder: row.accountHolder,
        verifiedAt: row.verifiedAt?.toISOString() ?? null,
        verifiedById: row.verifiedById,
        updatedAt: row.updatedAt.toISOString(),
      },
    });
  }

  /**
   * Marks the account verified — only the version the admin saw (`updatedAt`), else 409
   * `withdrawal.error.bank-account-changed`. Already verified (same version) → no-op 200. No
   * account → 404; the admin owns / staffs the shop → 403 (separation of duties).
   */
  async verify(
    adminId: string,
    vendorId: string,
    input: BankAccountVerify,
  ): Promise<PlatformVendorBankAccountResponse> {
    await this.prisma.client.$transaction(async (tx) => {
      await assertPlatformAdmin(tx, adminId);
      const locked = await tx.$queryRaw<{ updatedAt: Date; verified: boolean }[]>`
        SELECT updated_at AS "updatedAt", verified_at IS NOT NULL AS verified
        FROM vendor_bank_accounts WHERE vendor_id = ${vendorId} FOR UPDATE`;
      const current = locked[0];
      if (!current) throw new DomainError('common.error.not-found', { vendorId });
      await assertNotVendorMember(tx, adminId, vendorId);
      if (current.updatedAt.toISOString() !== input.updatedAt) {
        throw new DomainError('withdrawal.error.bank-account-changed');
      }
      if (current.verified) return;
      await tx.vendorBankAccount.update({
        where: { vendorId },
        data: { verifiedAt: new Date(), verifiedById: adminId },
      });
    });
    this.logger.log({ adminId, vendorId }, 'vendor bank account verified');
    return this.getForPlatform(adminId, vendorId);
  }

  /** Who files the shop's taxes (G2); applies to payouts released from now on. */
  async setTaxpayerType(
    adminId: string,
    vendorId: string,
    taxpayerType: TaxpayerType,
  ): Promise<PlatformVendor> {
    const row = await this.prisma.client.$transaction(async (tx) => {
      await assertPlatformAdmin(tx, adminId);
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM vendors WHERE id = ${vendorId} FOR UPDATE`;
      if (locked.length === 0) throw new DomainError('vendor.error.not-found', { id: vendorId });
      await assertNotVendorMember(tx, adminId, vendorId);
      return tx.vendor.update({ where: { id: vendorId }, data: { taxpayerType }, ...WITH_OWNER });
    });
    this.logger.log({ adminId, vendorId, taxpayerType }, 'vendor taxpayer type changed');
    return toPlatformVendor(row);
  }
}
