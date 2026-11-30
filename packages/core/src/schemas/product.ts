import { z } from 'zod';
import { ProductStatusSchema } from '../enums';
import {
  CategoryIdSchema,
  ProductIdSchema,
  ProductImageIdSchema,
  ProductVariantIdSchema,
  VendorIdSchema,
} from '../ids';
import { HttpUrlSchema, SlugSchema } from './common';
import { NonNegativeMoneySchema } from './money';

/**
 * Highest per-customer purchase limit a vendor may set on a product — the same ceiling as one cart
 * line (`MAX_CART_LINE_QUANTITY`); the DB backs 1..999 with CHECK `products_max_per_customer_check`.
 */
export const MAX_PER_CUSTOMER_LIMIT = 999;

/**
 * Vendor-set purchase limit of one product (decision H12): how many units — all its variants
 * together — one customer may hold in orders whose sub-order is not CANCELLED / REFUNDED (unpaid
 * ones included). Checkout enforces it (409 `checkout.error.purchase-limit-exceeded`), the cart only
 * advises it (409 `cart.error.purchase-limit-exceeded`, merge clamps). Shapes carry it `nullable`:
 * `null` = no limit.
 */
export const MaxPerCustomerSchema = z.number().int().min(1).max(MAX_PER_CUSTOMER_LIMIT);

/** JSONB variant attributes, e.g. `{ size: 'M', color: 'black' }`. */
export const VariantAttributesSchema = z.record(z.string().min(1), z.string());
export type VariantAttributes = z.infer<typeof VariantAttributesSchema>;

/**
 * Variant read shape. `stockAvailable` = stockOnHand − stockReserved, computed by the
 * API; raw reservation counters are internal and never exposed.
 */
export const ProductVariantSchema = z.object({
  id: ProductVariantIdSchema,
  productId: ProductIdSchema,
  sku: z.string().min(1),
  attributes: VariantAttributesSchema,
  price: NonNegativeMoneySchema,
  stockAvailable: z.number().int().nonnegative(),
});
export type ProductVariant = z.infer<typeof ProductVariantSchema>;

export const ProductImageSchema = z.object({
  id: ProductImageIdSchema,
  url: HttpUrlSchema,
  alt: z.string().nullable(),
  sortOrder: z.number().int(),
});
export type ProductImage = z.infer<typeof ProductImageSchema>;

/** Product read shape, resolved to the requested locale (name/slug/description). */
export const ProductSchema = z.object({
  id: ProductIdSchema,
  vendorId: VendorIdSchema,
  status: ProductStatusSchema,
  name: z.string().min(1),
  slug: SlugSchema,
  description: z.string().nullable(),
  basePrice: NonNegativeMoneySchema,
  primaryImageUrl: HttpUrlSchema.nullable(),
  images: z.array(ProductImageSchema),
  categoryIds: z.array(CategoryIdSchema),
  variants: z.array(ProductVariantSchema),
});
export type Product = z.infer<typeof ProductSchema>;
