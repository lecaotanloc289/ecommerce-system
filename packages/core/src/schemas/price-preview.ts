import { z } from 'zod';
import { CouponScopeSchema, CurrencySchema } from '../enums';
import { VendorIdSchema } from '../ids';
import { CheckoutSchema } from './checkout';
import { NonNegativeMoneySchema } from './money';

/**
 * Body of `POST /v1/cart/price-preview`: the pricing part of a checkout (items, one shipping
 * method per vendor, coupon codes). No address or provider — they do not change the price.
 */
export const PricePreviewRequestSchema = CheckoutSchema.pick({
  items: true,
  shippingMethodIds: true,
  couponCodes: true,
});
export type PricePreviewRequest = z.infer<typeof PricePreviewRequestSchema>;

/** One vendor's share of the previewed order (what its sub-order would hold). */
export const PricePreviewSubOrderSchema = z.object({
  vendorId: VendorIdSchema,
  subtotal: NonNegativeMoneySchema,
  shipping: NonNegativeMoneySchema,
  vendorDiscount: NonNegativeMoneySchema,
  platformDiscount: NonNegativeMoneySchema,
  /** subtotal + shipping − vendorDiscount − platformDiscount. */
  total: NonNegativeMoneySchema,
});
export type PricePreviewSubOrder = z.infer<typeof PricePreviewSubOrderSchema>;

/** A coupon the order would redeem and the discount it gives. */
export const PricePreviewCouponSchema = z.object({
  code: z.string().min(1),
  scope: CouponScopeSchema,
  vendorId: VendorIdSchema.nullable(),
  discount: NonNegativeMoneySchema,
});
export type PricePreviewCoupon = z.infer<typeof PricePreviewCouponSchema>;

/**
 * Result of `POST /v1/cart/price-preview`: the exact numbers `POST /v1/orders/checkout` would
 * charge right now (same `priceOrder` inputs), without reserving stock or redeeming coupons.
 * Commission is not shown to customers.
 */
export const PricePreviewSchema = z.object({
  currency: CurrencySchema,
  subOrders: z.array(PricePreviewSubOrderSchema),
  coupons: z.array(PricePreviewCouponSchema),
  itemsTotal: NonNegativeMoneySchema,
  shippingTotal: NonNegativeMoneySchema,
  discountTotal: NonNegativeMoneySchema,
  grandTotal: NonNegativeMoneySchema,
});
export type PricePreview = z.infer<typeof PricePreviewSchema>;
