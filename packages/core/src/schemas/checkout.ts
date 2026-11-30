import { z } from 'zod';
import { PaymentProviderSchema } from '../enums';
import { AddressIdSchema, ShippingMethodIdSchema } from '../ids';
import { CartLineInputSchema } from './cart';

// Payload sanity bounds only. Business limits (e.g. PlatformSettings.maxCouponStack)
// live in the DB and are enforced by the server, never baked in here.
const MAX_CHECKOUT_LINES = 100;
const MAX_COUPON_CODES = 20;

/**
 * Abuse bound, not a business tunable: how many unpaid orders (AWAITING_PAYMENT, payment deadline
 * not passed) one customer may hold at once. Every unpaid order reserves stock and counts coupon
 * uses until it is paid, cancelled or expires; the cap bounds how many orders (so coupon uses and
 * repeated reservations) one account holds. It does NOT bound the quantity of one order, nor the
 * cancel + checkout renewal of a hold: `MAX_UNPAID_ORDERS_PER_DAY` bounds the renewals and the
 * vendor's per-product `maxPerCustomer` the quantity (decision H12). Checkout refuses past it with
 * 409 `checkout.error.too-many-unpaid-orders {limit}` (checked under the buyer's row lock).
 */
export const MAX_OPEN_UNPAID_ORDERS = 3;

/**
 * Abuse bound, not a business tunable (decision H12): how many unpaid orders one customer may
 * create per rolling `UNPAID_ORDERS_WINDOW_MS`. Unpaid = still AWAITING_PAYMENT, or CANCELLED
 * without a CONFIRMED / REFUNDED payment (cancelled by the customer or expired). Without it one
 * account could hold a variant's whole stock forever by cancelling (or letting expire) and checking
 * out again before anyone else. Checkout refuses past it with 409
 * `checkout.error.too-many-recent-unpaid-orders {limit, retryAt}` (`retryAt` = ISO instant the
 * oldest counted order leaves the window; checked under the buyer's row lock). Payment retries
 * create no order and do not count.
 */
export const MAX_UNPAID_ORDERS_PER_DAY = 5;

/** The rolling window of `MAX_UNPAID_ORDERS_PER_DAY`: 24 hours. */
export const UNPAID_ORDERS_WINDOW_MS = 24 * 60 * 60 * 1000;

const isUnique = (values: readonly string[]): boolean => new Set(values).size === values.length;

/** Codes are case-insensitive: normalised (trim + uppercase) so `welcome10` matches `WELCOME10`. */
export const CouponCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .min(1)
  .max(64)
  .regex(/^\S+$/, { message: 'Coupon code cannot contain spaces' });
export type CouponCode = z.infer<typeof CouponCodeSchema>;

/**
 * Body of `POST /v1/orders/checkout` (the `Idempotency-Key` travels as a header — see
 * IdempotencyKeySchema). The server splits `items` into one SubOrder per vendor.
 *
 * Shipping is chosen per sub-order by sending one `shippingMethodId` per vendor in the
 * cart. There is deliberately no client `vendorId`: every ShippingMethod belongs to a
 * vendor, so the server resolves the vendor from the DB and rejects a missing/duplicate
 * method per vendor (`checkout.error.shipping-method-missing` / `-invalid`).
 */
export const CheckoutSchema = z.object({
  items: z
    .array(CartLineInputSchema)
    .min(1)
    .max(MAX_CHECKOUT_LINES)
    .refine((items) => isUnique(items.map((i) => i.variantId)), 'Duplicate variantId in items'),
  addressId: AddressIdSchema,
  shippingMethodIds: z
    .array(ShippingMethodIdSchema)
    .min(1)
    .refine(isUnique, 'Duplicate shippingMethodId'),
  couponCodes: z
    .array(CouponCodeSchema)
    .max(MAX_COUPON_CODES)
    .refine(isUnique, 'Duplicate coupon code')
    .default([]),
  provider: PaymentProviderSchema,
  /** Customer agrees to receive order updates from each shop on Zalo (sent to the address phone). */
  zaloOptIn: z.boolean().default(false),
});
export type Checkout = z.infer<typeof CheckoutSchema>;
