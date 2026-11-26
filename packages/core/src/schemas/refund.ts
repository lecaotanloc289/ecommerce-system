import { z } from 'zod';
import { PaymentProviderSchema, RefundStatusSchema } from '../enums';
import {
  OrderIdSchema,
  PaymentIdSchema,
  RefundIdSchema,
  SubOrderIdSchema,
  UserIdSchema,
  VendorIdSchema,
} from '../ids';
import { PageQuerySchema, PageSchema } from './common';
import { IsoDateTimeSchema } from './datetime';
import { NonNegativeMoneySchema } from './money';

/**
 * Body of `POST /v1/platform/sub-orders/:id/refund` (admin). MVP refunds the whole sub-order,
 * so there is no amount — the server uses the sub-order's paid total.
 */
export const RefundCreateSchema = z.object({
  reason: z.string().trim().min(1).max(500),
});
export type RefundCreate = z.infer<typeof RefundCreateSchema>;

/**
 * A refund of one whole sub-order, or — `subOrderId` null — an order-level refund of one whole
 * duplicate payment (`paymentId`) that is tied to no sub-order.
 */
export const RefundSchema = z.object({
  id: RefundIdSchema,
  subOrderId: SubOrderIdSchema.nullable(),
  paymentId: PaymentIdSchema,
  amount: NonNegativeMoneySchema,
  status: RefundStatusSchema,
  reason: z.string(),
  providerRefundId: z.string().nullable(),
  requestedById: UserIdSchema,
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Refund = z.infer<typeof RefundSchema>;

/** `GET /v1/platform/refunds?status=&cursor=&limit=` (platform console), newest first. */
export const RefundListQuerySchema = PageQuerySchema.extend({
  status: RefundStatusSchema.optional(),
});
export type RefundListQuery = z.infer<typeof RefundListQuerySchema>;

/**
 * Console row: the refund plus the order and vendor it belongs to (for linking). `vendorId` is
 * null for an order-level refund (a duplicate payment belongs to no vendor).
 */
export const RefundListItemSchema = RefundSchema.extend({
  orderId: OrderIdSchema,
  vendorId: VendorIdSchema.nullable(),
});
export type RefundListItem = z.infer<typeof RefundListItemSchema>;

export const RefundPageSchema = PageSchema(RefundListItemSchema);
export type RefundPage = z.infer<typeof RefundPageSchema>;

/**
 * A duplicate payment waiting for a refund (`GET /v1/platform/payments/duplicates`): a CONFIRMED
 * payment that is not the one the order's sale consumed, whose money sits in the order's escrow
 * tied to no sub-order, and that has no refund yet. `confirmedAt` = when the provider confirmed
 * it. Refund it with `POST /v1/platform/payments/:id/refund-duplicate` (body `RefundCreate`).
 */
export const DuplicatePaymentSchema = z.object({
  id: PaymentIdSchema,
  orderId: OrderIdSchema,
  attemptNo: z.number().int().min(1),
  provider: PaymentProviderSchema,
  amount: NonNegativeMoneySchema,
  providerTxnId: z.string().nullable(),
  confirmedAt: IsoDateTimeSchema,
});
export type DuplicatePayment = z.infer<typeof DuplicatePaymentSchema>;

/** `GET /v1/platform/payments/duplicates?cursor=&limit=` (platform console), newest first. */
export const DuplicatePaymentListQuerySchema = PageQuerySchema;
export type DuplicatePaymentListQuery = z.infer<typeof DuplicatePaymentListQuerySchema>;

export const DuplicatePaymentPageSchema = PageSchema(DuplicatePaymentSchema);
export type DuplicatePaymentPage = z.infer<typeof DuplicatePaymentPageSchema>;
