import { Injectable, Logger } from '@nestjs/common';
import {
  DomainError,
  type VendorProfile,
  VendorProfileSchema,
  type VendorProfileUpdate,
} from '@repo/core';
import type { Prisma } from '@repo/db';
import { assertVendorOwner } from '../crm/crm-access';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { assertVendorActive } from './vendor-scope';

type VendorRow = Prisma.VendorGetPayload<object>;

function toProfile(row: VendorRow): VendorProfile {
  return VendorProfileSchema.parse({
    id: row.id,
    slug: row.slug,
    displayName: row.displayName,
    logoUrl: row.logoUrl,
    bannerUrl: row.bannerUrl,
    description: row.description,
    returnPolicy: { vi: row.returnPolicyVi, en: row.returnPolicyEn },
    shippingPolicy: { vi: row.shippingPolicyVi, en: row.shippingPolicyEn },
    supportHours: row.supportHours,
    updatedAt: row.updatedAt.toISOString(),
  });
}

/**
 * The shop profile shown on the storefront (plan 2026-11-30 T11.3, `/v1/vendor/profile`).
 * Owner only: `@Roles('VENDOR_OWNER')` plus a DB re-check of `VENDOR_OWNER` on THIS vendor (JWT
 * roles are not per vendor); writes also re-check the vendor is ACTIVE. The slug never changes.
 */
@Injectable()
export class VendorProfileService {
  private readonly logger = new Logger(VendorProfileService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  async get(vendorId: string, userId: string): Promise<VendorProfile> {
    await assertVendorOwner(this.prisma.client, userId, vendorId);
    const row = await this.prisma.client.vendor.findUnique({ where: { id: vendorId } });
    if (!row) throw new DomainError('vendor.error.not-found');
    return toProfile(row);
  }

  /**
   * Replaces the texts; `logoKey` / `bannerKey`: omitted = keep, `null` = remove, a key = the
   * caller vendor's own media upload (`assertOwnedKey`, else 422 `upload.error.invalid-key`),
   * stored as its public URL.
   */
  async update(
    vendorId: string,
    userId: string,
    body: VendorProfileUpdate,
  ): Promise<VendorProfile> {
    const owner = { type: 'vendor', vendorId } as const;
    const image = (key: string | null | undefined): string | null | undefined =>
      key === undefined || key === null
        ? key
        : this.storage.publicUrl(this.storage.assertOwnedKey(key, owner));
    const logoUrl = image(body.logoKey);
    const bannerUrl = image(body.bannerKey);
    const row = await this.prisma.client.$transaction(async (tx) => {
      await assertVendorActive(tx, vendorId);
      await assertVendorOwner(tx, userId, vendorId);
      return tx.vendor.update({
        where: { id: vendorId },
        data: {
          displayName: body.displayName,
          description: body.description,
          ...(logoUrl !== undefined && { logoUrl }),
          ...(bannerUrl !== undefined && { bannerUrl }),
          returnPolicyVi: body.returnPolicy.vi,
          returnPolicyEn: body.returnPolicy.en,
          shippingPolicyVi: body.shippingPolicy.vi,
          shippingPolicyEn: body.shippingPolicy.en,
          supportHours: body.supportHours,
        },
      });
    });
    this.logger.log({ userId, vendorId }, 'vendor profile updated');
    return toProfile(row);
  }
}
