import { describe, expect, it } from 'vitest';
import {
  CouponListQuerySchema,
  PlatformCategoryCreateSchema,
  PlatformCategoryMoveSchema,
  PlatformVendorCommissionSchema,
  PricePreviewRequestSchema,
  UploadPurposeSchema,
  VendorProfileUpdateSchema,
  couponStatus,
} from '../src';

const ID = '01JC0000000000000000000011';

describe('content admin schemas (T11.3)', () => {
  it('creates a category with both translations and an optional commission override', () => {
    const parsed = PlatformCategoryCreateSchema.parse({
      translations: {
        vi: { name: ' Thời trang ', slug: 'thoi-trang' },
        en: { name: 'Fashion', slug: 'fashion' },
      },
      commissionBpsOverride: null,
    });
    expect(parsed.parentId).toBeNull();
    expect(parsed.translations.vi.name).toBe('Thời trang');
    expect(
      PlatformCategoryCreateSchema.safeParse({
        translations: { vi: { name: 'A', slug: 'a' } },
        commissionBpsOverride: null,
      }).success,
    ).toBe(false);
    expect(
      PlatformCategoryCreateSchema.safeParse({
        translations: { vi: { name: 'A', slug: 'Not A Slug' }, en: { name: 'A', slug: 'a' } },
        commissionBpsOverride: null,
      }).success,
    ).toBe(false);
  });

  it('bounds commission overrides to 0..10000 bps', () => {
    expect(PlatformVendorCommissionSchema.parse({ commissionBpsOverride: 0 })).toEqual({
      commissionBpsOverride: 0,
    });
    expect(PlatformVendorCommissionSchema.parse({ commissionBpsOverride: null })).toEqual({
      commissionBpsOverride: null,
    });
    expect(
      PlatformVendorCommissionSchema.safeParse({ commissionBpsOverride: 10_001 }).success,
    ).toBe(false);
    expect(PlatformVendorCommissionSchema.safeParse({ commissionBpsOverride: 1.5 }).success).toBe(
      false,
    );
  });

  it('moves a category to a parent (or root) at a non-negative position', () => {
    expect(PlatformCategoryMoveSchema.parse({ parentId: null, position: 0 })).toEqual({
      parentId: null,
      position: 0,
    });
    expect(PlatformCategoryMoveSchema.safeParse({ parentId: ID, position: -1 }).success).toBe(
      false,
    );
    expect(PlatformCategoryMoveSchema.safeParse({ parentId: 'x', position: 1 }).success).toBe(
      false,
    );
  });

  it('derives the coupon status from the switch and the window', () => {
    const window = { startsAt: '2026-01-01T00:00:00.000Z', endsAt: '2026-02-01T00:00:00.000Z' };
    expect(couponStatus({ ...window, isActive: false }, new Date('2026-01-15'))).toBe('DISABLED');
    expect(couponStatus({ ...window, isActive: true }, new Date('2025-12-31'))).toBe('SCHEDULED');
    expect(couponStatus({ ...window, isActive: true }, new Date('2026-01-01T00:00:00.000Z'))).toBe(
      'ACTIVE',
    );
    expect(couponStatus({ ...window, isActive: true }, new Date('2026-02-01T00:00:00.000Z'))).toBe(
      'EXPIRED',
    );
    expect(CouponListQuerySchema.parse({ q: '  ', status: 'ACTIVE' })).toMatchObject({
      status: 'ACTIVE',
    });
    expect(CouponListQuerySchema.parse({ q: '  ' }).q).toBeUndefined();
    expect(CouponListQuerySchema.safeParse({ status: 'OPEN' }).success).toBe(false);
  });

  it('normalises the shop profile: blank texts become null, keys are optional', () => {
    const parsed = VendorProfileUpdateSchema.parse({
      displayName: ' Shop A ',
      description: '   ',
      returnPolicy: { vi: ' Đổi trả 7 ngày ', en: '' },
      shippingPolicy: { vi: null, en: null },
      supportHours: '',
    });
    expect(parsed).toEqual({
      displayName: 'Shop A',
      description: null,
      returnPolicy: { vi: 'Đổi trả 7 ngày', en: null },
      shippingPolicy: { vi: null, en: null },
      supportHours: null,
    });
    expect(parsed.logoKey).toBeUndefined();
    expect(
      VendorProfileUpdateSchema.safeParse({ ...parsed, displayName: ' ', bannerKey: null }).success,
    ).toBe(false);
    expect(
      VendorProfileUpdateSchema.safeParse({ ...parsed, bannerKey: '../etc/passwd' }).success,
    ).toBe(false);
    expect(UploadPurposeSchema.parse('vendor-banner')).toBe('vendor-banner');
  });

  it('previews prices from the pricing part of a checkout body only', () => {
    const parsed = PricePreviewRequestSchema.parse({
      items: [{ variantId: ID, quantity: 2 }],
      shippingMethodIds: [ID],
      couponCodes: [' welcome10 '],
      addressId: ID,
    });
    expect(parsed).toEqual({
      items: [{ variantId: ID, quantity: 2 }],
      shippingMethodIds: [ID],
      couponCodes: ['WELCOME10'],
    });
    expect(
      PricePreviewRequestSchema.parse({ items: parsed.items, shippingMethodIds: [ID] }).couponCodes,
    ).toEqual([]);
    expect(
      PricePreviewRequestSchema.safeParse({ items: [], shippingMethodIds: [ID] }).success,
    ).toBe(false);
  });
});
