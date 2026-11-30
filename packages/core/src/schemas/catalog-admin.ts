import { z } from 'zod';
import { CategoryIdSchema, VendorIdSchema } from '../ids';
import { HttpUrlSchema, SlugSchema } from './common';
import { IsoDateTimeSchema } from './datetime';
import { UploadKeySchema } from './upload';

// Content admin (plan 2026-11-30 T11.3): platform category management, per-vendor commission
// override, and the shop profile a vendor owner edits.

/** 0..10000 basis points (10000 = 100%), same unit as `PlatformSettings.commissionBps`. */
export const CommissionBpsSchema = z.number().int().min(0).max(10_000);

// ---------------------------------------------------------------- categories

/** One locale's name + slug of a category (slug unique per locale, 409 on a clash). */
export const CategoryLocaleTextSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: SlugSchema.min(1),
});
export type CategoryLocaleText = z.infer<typeof CategoryLocaleTextSchema>;

/**
 * Body of `PUT /v1/platform/categories/:id`: both translations (replaced) + the commission
 * override (`null` = the platform rate). Parent and position move through `…/move`.
 */
export const PlatformCategoryUpdateSchema = z.object({
  translations: z.object({ vi: CategoryLocaleTextSchema, en: CategoryLocaleTextSchema }),
  commissionBpsOverride: CommissionBpsSchema.nullable(),
});
export type PlatformCategoryUpdate = z.infer<typeof PlatformCategoryUpdateSchema>;

/** Body of `POST /v1/platform/categories`: a new category, last among its siblings. */
export const PlatformCategoryCreateSchema = PlatformCategoryUpdateSchema.extend({
  parentId: CategoryIdSchema.nullable().default(null),
});
export type PlatformCategoryCreate = z.infer<typeof PlatformCategoryCreateSchema>;

/**
 * Body of `POST /v1/platform/categories/:id/move`: the new parent (`null` = root) and the
 * 0-based position among its siblings (past the end = last). Siblings are renumbered 0..n-1.
 * Moving a category under itself or one of its descendants → 422 `category.error.cycle`.
 */
export const PlatformCategoryMoveSchema = z.object({
  parentId: CategoryIdSchema.nullable(),
  position: z.number().int().min(0).max(10_000),
});
export type PlatformCategoryMove = z.infer<typeof PlatformCategoryMoveSchema>;

/** Console read of one category: raw vi / en texts (`null` when that translation is missing). */
export const PlatformCategorySchema = z.object({
  id: CategoryIdSchema,
  parentId: CategoryIdSchema.nullable(),
  sortOrder: z.number().int(),
  commissionBpsOverride: CommissionBpsSchema.nullable(),
  translations: z.object({
    vi: CategoryLocaleTextSchema.nullable(),
    en: CategoryLocaleTextSchema.nullable(),
  }),
  /** Products linked to this category itself (not its subcategories). */
  productCount: z.number().int().nonnegative(),
  /** Set = archived: hidden from the storefront, not selectable for new product links. */
  archivedAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type PlatformCategory = z.infer<typeof PlatformCategorySchema>;

/** `GET /v1/platform/categories`: every category (archived too), parents before children, siblings by `sortOrder`. */
export const PlatformCategoryListSchema = z.object({ items: z.array(PlatformCategorySchema) });
export type PlatformCategoryList = z.infer<typeof PlatformCategoryListSchema>;

// ---------------------------------------------------------------- vendor commission

/** Body of `PUT /v1/platform/vendors/:id/commission` (`null` = back to category / platform rate). */
export const PlatformVendorCommissionSchema = z.object({
  commissionBpsOverride: CommissionBpsSchema.nullable(),
});
export type PlatformVendorCommission = z.infer<typeof PlatformVendorCommissionSchema>;

// ---------------------------------------------------------------- shop profile

export const VENDOR_POLICY_MAX_LENGTH = 5000;
export const VENDOR_DESCRIPTION_MAX_LENGTH = 2000;

/** Optional free text: trimmed, blank → `null`. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((v) => (v === '' ? null : v));

/** A text kept per storefront locale; `null` = none in that language. */
export const LocalizedTextSchema = z.object({
  vi: z.string().nullable(),
  en: z.string().nullable(),
});
export type LocalizedText = z.infer<typeof LocalizedTextSchema>;

const LocalizedPolicyInputSchema = z.object({
  vi: optionalText(VENDOR_POLICY_MAX_LENGTH),
  en: optionalText(VENDOR_POLICY_MAX_LENGTH),
});

/** `GET /v1/vendor/profile` (owner): the shop profile shown on the storefront. Slug is fixed. */
export const VendorProfileSchema = z.object({
  id: VendorIdSchema,
  slug: SlugSchema,
  displayName: z.string().min(1),
  logoUrl: HttpUrlSchema.nullable(),
  bannerUrl: HttpUrlSchema.nullable(),
  description: z.string().nullable(),
  returnPolicy: LocalizedTextSchema,
  shippingPolicy: LocalizedTextSchema,
  supportHours: z.string().nullable(),
  updatedAt: IsoDateTimeSchema,
});
export type VendorProfile = z.infer<typeof VendorProfileSchema>;

/**
 * Body of `PUT /v1/vendor/profile` (owner). Text fields replace the stored values (blank =
 * cleared). Images travel as upload keys (D13): `logoKey` from a `vendor-logo` upload,
 * `bannerKey` from a `vendor-banner` upload; omit a key to keep the current image, `null`
 * removes it. The slug cannot change.
 */
export const VendorProfileUpdateSchema = z.object({
  displayName: z.string().trim().min(1).max(120),
  description: optionalText(VENDOR_DESCRIPTION_MAX_LENGTH),
  logoKey: UploadKeySchema.nullable().optional(),
  bannerKey: UploadKeySchema.nullable().optional(),
  returnPolicy: LocalizedPolicyInputSchema,
  shippingPolicy: LocalizedPolicyInputSchema,
  supportHours: optionalText(200),
});
export type VendorProfileUpdate = z.infer<typeof VendorProfileUpdateSchema>;
