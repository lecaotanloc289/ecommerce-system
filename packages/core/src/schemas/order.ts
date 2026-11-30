import { z } from 'zod';
import {
  OrderStatusSchema,
  PaymentProviderSchema,
  PaymentStatusSchema,
  SubOrderRefundReasonSchema,
  SubOrderStatusSchema,
} from '../enums';
import { SUB_ORDER_SLA_KINDS } from '../orders/sla';
import {
  OrderIdSchema,
  OrderItemIdSchema,
  ProductIdSchema,
  ProductVariantIdSchema,
  SubOrderIdSchema,
  VendorIdSchema,
} from '../ids';
import { AddressSchema } from './address';
import { HttpUrlSchema, PageQuerySchema, PageSchema, SlugSchema } from './common';
import { IsoDateTimeSchema } from './datetime';
import { NonNegativeMoneySchema } from './money';
import { VariantAttributesSchema } from './product';

/** Line of a sub-order. Title, attributes and price are the checkout-time snapshot. */
export const OrderItemSchema = z.object({
  id: OrderItemIdSchema,
  variantId: ProductVariantIdSchema,
  /** Lets clients link back to the product and file a review (`ReviewCreate.productId`). */
  productId: ProductIdSchema,
  /** Current slug of the product in the reader's locale (vi fallback) for `/product/<slug>` links; null if it has no translation. */
  productSlug: SlugSchema.nullable(),
  productTitle: z.string().min(1),
  attributes: VariantAttributesSchema,
  unitPrice: NonNegativeMoneySchema,
  quantity: z.number().int().min(1),
  lineTotal: NonNegativeMoneySchema,
});
export type OrderItem = z.infer<typeof OrderItemSchema>;

/** Address copied into the sub-order at checkout (`SubOrder.shippingAddress`); later edits never touch it. */
export const ShippingAddressSnapshotSchema = AddressSchema.omit({ id: true, isDefault: true });
export type ShippingAddressSnapshot = z.infer<typeof ShippingAddressSnapshotSchema>;

/**
 * One vendor's part of an order, as the customer sees it (no commission).
 * `total` = subtotal + shipping − vendorDiscount − platformDiscount (what this sub-order is paid with).
 */
export const SubOrderSchema = z.object({
  id: SubOrderIdSchema,
  orderId: OrderIdSchema,
  vendorId: VendorIdSchema,
  vendorName: z.string().min(1),
  status: SubOrderStatusSchema,
  items: z.array(OrderItemSchema),
  subtotal: NonNegativeMoneySchema,
  shipping: NonNegativeMoneySchema,
  vendorDiscount: NonNegativeMoneySchema,
  platformDiscount: NonNegativeMoneySchema,
  total: NonNegativeMoneySchema,
  shippingMethodName: z.string().nullable(),
  shippingAddress: ShippingAddressSnapshotSchema,
  carrier: z.string().nullable(),
  trackingNumber: z.string().nullable(),
  shippedAt: IsoDateTimeSchema.nullable(),
  deliveredAt: IsoDateTimeSchema.nullable(),
  completedAt: IsoDateTimeSchema.nullable(),
  cancelledAt: IsoDateTimeSchema.nullable(),
  /** Why it was refunded before fulfilment (shop reject, buyer cancel, SLA); null otherwise. */
  refundReason: SubOrderRefundReasonSchema.nullable(),
  /** Free-text note given with `refundReason` (shop / buyer); null when none. */
  refundNote: z.string().nullable(),
  createdAt: IsoDateTimeSchema,
});
export type SubOrder = z.infer<typeof SubOrderSchema>;

export const SubOrderSlaKindSchema = z.enum(SUB_ORDER_SLA_KINDS);

/**
 * Deadline of the sub-order's current phase (G5): ACCEPT (PAID, refunded by the system after it),
 * SHIP (PROCESSING, refunded after it) or AUTO_DELIVER (SHIPPED, marked DELIVERED after it).
 */
export const SubOrderSlaDeadlineSchema = z.object({
  kind: SubOrderSlaKindSchema,
  dueAt: IsoDateTimeSchema,
});
export type SubOrderSlaDeadlineView = z.infer<typeof SubOrderSlaDeadlineSchema>;

/**
 * Sub-order as the owning vendor sees it: adds the commission snapshot, net payout and the
 * deadline of the current phase (`slaDeadline`, null when the phase has none).
 */
export const VendorSubOrderSchema = SubOrderSchema.extend({
  commission: NonNegativeMoneySchema,
  net: NonNegativeMoneySchema,
  slaDeadline: SubOrderSlaDeadlineSchema.nullable(),
});
export type VendorSubOrder = z.infer<typeof VendorSubOrderSchema>;

/**
 * Sub-order statuses a vendor can see: only sub-orders that were paid. AWAITING_PAYMENT and
 * CANCELLED (only ever reached from AWAITING_PAYMENT) are hidden from vendor reads (404 / absent).
 */
export const VendorSubOrderStatusSchema = SubOrderStatusSchema.exclude([
  'AWAITING_PAYMENT',
  'CANCELLED',
]);
export type VendorSubOrderStatus = z.infer<typeof VendorSubOrderStatusSchema>;

/** Query of `GET /v1/vendor/sub-orders` (newest first, optional status filter). */
export const VendorSubOrderQuerySchema = PageQuerySchema.extend({
  status: VendorSubOrderStatusSchema.optional(),
});
export type VendorSubOrderQuery = z.infer<typeof VendorSubOrderQuerySchema>;

/** Page of `GET /v1/vendor/sub-orders`. */
export const VendorSubOrderPageSchema = PageSchema(VendorSubOrderSchema);
export type VendorSubOrderPage = z.infer<typeof VendorSubOrderPageSchema>;

/** Order aggregate root (customer-facing). `status` is derived from the sub-orders. */
export const OrderSchema = z.object({
  id: OrderIdSchema,
  status: OrderStatusSchema,
  itemsTotal: NonNegativeMoneySchema,
  shippingTotal: NonNegativeMoneySchema,
  discountTotal: NonNegativeMoneySchema,
  grandTotal: NonNegativeMoneySchema,
  paymentDeadlineAt: IsoDateTimeSchema.nullable(),
  subOrders: z.array(SubOrderSchema),
  createdAt: IsoDateTimeSchema,
});
export type Order = z.infer<typeof OrderSchema>;

/** Row of the order history list (`GET /v1/orders`). */
export const OrderSummarySchema = z.object({
  id: OrderIdSchema,
  status: OrderStatusSchema,
  grandTotal: NonNegativeMoneySchema,
  itemCount: z.number().int().nonnegative(),
  subOrderCount: z.number().int().positive(),
  createdAt: IsoDateTimeSchema,
});
export type OrderSummary = z.infer<typeof OrderSummarySchema>;

/** Page of `GET /v1/orders` (newest first). */
export const OrderSummaryPageSchema = PageSchema(OrderSummarySchema);
export type OrderSummaryPage = z.infer<typeof OrderSummaryPageSchema>;

/**
 * Response of `GET /v1/orders/:id/payment`. The worker creates the provider session
 * asynchronously, so `redirectUrl` is null until it is ready (clients poll).
 */
export const PaymentSessionSchema = z.object({
  status: PaymentStatusSchema,
  redirectUrl: HttpUrlSchema.nullable(),
  expiresAt: IsoDateTimeSchema.nullable(),
});
export type PaymentSession = z.infer<typeof PaymentSessionSchema>;

/**
 * Body of `POST /v1/orders/:id/payments` (new payment attempt). `provider` switches the gateway;
 * omitted = same provider as the previous attempt. The amount is always re-read from the order.
 */
export const PaymentRetrySchema = z.object({
  provider: PaymentProviderSchema.optional(),
});
export type PaymentRetry = z.infer<typeof PaymentRetrySchema>;

/** Body of `POST /v1/vendor/sub-orders/:id/ship`. */
export const SubOrderShipSchema = z.object({
  carrier: z.string().trim().min(1).max(80),
  trackingNumber: z.string().trim().min(1).max(80),
});
export type SubOrderShip = z.infer<typeof SubOrderShipSchema>;

/** Reasons a shop may give when rejecting a paid sub-order (`POST /v1/vendor/sub-orders/:id/reject`). */
export const VendorRejectReasonSchema = SubOrderRefundReasonSchema.extract([
  'VENDOR_OUT_OF_STOCK',
  'VENDOR_CANNOT_SHIP',
  'VENDOR_PRICING_ERROR',
  'VENDOR_OTHER',
]);
export type VendorRejectReason = z.infer<typeof VendorRejectReasonSchema>;

/** Reasons a buyer may give when cancelling a paid sub-order not yet accepted by the shop. */
export const CustomerCancelReasonSchema = SubOrderRefundReasonSchema.extract([
  'CUSTOMER_CHANGED_MIND',
  'CUSTOMER_ORDERED_BY_MISTAKE',
  'CUSTOMER_FOUND_BETTER_PRICE',
  'CUSTOMER_OTHER',
]);
export type CustomerCancelReason = z.infer<typeof CustomerCancelReasonSchema>;

export const SUB_ORDER_REFUND_NOTE_MAX_LENGTH = 500;

/** Optional note; blank = absent. Required when the reason is `*_OTHER`. */
const refundNote = z
  .string()
  .trim()
  .max(SUB_ORDER_REFUND_NOTE_MAX_LENGTH)
  .optional()
  .transform((v) => (v === undefined || v === '' ? undefined : v));

function noteRequiredForOther(value: { reason: string; note?: string | undefined }): boolean {
  return !value.reason.endsWith('_OTHER') || value.note !== undefined;
}

const NOTE_REQUIRED = { message: 'A note is required for this reason', path: ['note'] };

/** Body of `POST /v1/vendor/sub-orders/:id/reject` (PAID / PROCESSING → REFUNDED, whole sub-order). */
export const SubOrderRejectSchema = z
  .object({ reason: VendorRejectReasonSchema, note: refundNote })
  .refine(noteRequiredForOther, NOTE_REQUIRED);
export type SubOrderReject = z.infer<typeof SubOrderRejectSchema>;

/** Body of `POST /v1/orders/:orderId/sub-orders/:id/cancel` (PAID → REFUNDED, whole sub-order). */
export const SubOrderCancelSchema = z
  .object({ reason: CustomerCancelReasonSchema, note: refundNote })
  .refine(noteRequiredForOther, NOTE_REQUIRED);
export type SubOrderCancel = z.infer<typeof SubOrderCancelSchema>;
