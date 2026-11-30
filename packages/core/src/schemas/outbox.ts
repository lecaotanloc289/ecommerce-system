import { z } from 'zod';
import { PaymentProviderSchema } from '../enums';
import {
  CrmCampaignIdSchema,
  OrderIdSchema,
  PaymentIdSchema,
  RefundIdSchema,
  SubOrderIdSchema,
  UserIdSchema,
  VendorApplicationIdSchema,
  VendorIdSchema,
  VendorInvitationIdSchema,
  VendorWithdrawalIdSchema,
} from '../ids';

// Payloads of `outbox_events` rows (Golden Rule #9). Written by the API inside the business
// transaction, consumed by the worker (`@workers/jobs`). Payloads carry ids only (+ the provider):
// handlers re-read current state from the DB, so a payload never goes stale or leaks money data.
// Every order event uses `aggregateType = 'order'` and `aggregateId = orderId`.

export const ORDER_AGGREGATE_TYPE = 'order';

/** `order.created` — checkout committed (customer email: "order received"). */
export const OrderCreatedEventSchema = z.object({
  orderId: OrderIdSchema,
  customerId: UserIdSchema,
});
export type OrderCreatedEvent = z.infer<typeof OrderCreatedEventSchema>;

/**
 * `payment.requested` — a Payment attempt is PENDING without a provider session; the worker calls
 * `PaymentProvider.createSession` and writes `Payment.redirectUrl` / `expiresAt` (roadmap D2).
 * Skip it when the payment is no longer PENDING.
 */
export const PaymentRequestedEventSchema = z.object({
  orderId: OrderIdSchema,
  paymentId: PaymentIdSchema,
  provider: PaymentProviderSchema,
  attemptNo: z.number().int().positive(),
});
export type PaymentRequestedEvent = z.infer<typeof PaymentRequestedEventSchema>;

/** Why an unpaid order was cancelled: by the customer, or by the payment-expiry job (T3.2). */
export const OrderCancelReasonSchema = z.enum(['CUSTOMER', 'PAYMENT_EXPIRED']);
export type OrderCancelReason = z.infer<typeof OrderCancelReasonSchema>;

/** `order.cancelled` — every sub-order went AWAITING_PAYMENT → CANCELLED, stock released. */
export const OrderCancelledEventSchema = z.object({
  orderId: OrderIdSchema,
  customerId: UserIdSchema,
  reason: OrderCancelReasonSchema,
});
export type OrderCancelledEvent = z.infer<typeof OrderCancelledEventSchema>;

/**
 * `order.paid` — a payment was confirmed (T3.1): sub-orders PAID, escrow IN posted, stock
 * committed (customer + vendor emails).
 */
export const OrderPaidEventSchema = z.object({
  orderId: OrderIdSchema,
  customerId: UserIdSchema,
});
export type OrderPaidEvent = z.infer<typeof OrderPaidEventSchema>;

/**
 * `refund.requested` — a Refund row is PENDING (admin refund of a whole sub-order, T3.5, a
 * payment that arrived for a cancelled order, T3.1, or — `subOrderId` null — an order-level refund
 * of a duplicate payment, T8.4); the worker calls `PaymentProvider.refund`
 * and moves the Refund to SUCCEEDED / FAILED. Skip it when the refund is no longer PENDING.
 * The ledger (escrow → customer) is already written by the API transaction.
 */
export const RefundRequestedEventSchema = z.object({
  refundId: RefundIdSchema,
  orderId: OrderIdSchema,
  subOrderId: SubOrderIdSchema.nullable(),
});
export type RefundRequestedEvent = z.infer<typeof RefundRequestedEventSchema>;

/** `sub-order.shipped` — vendor entered carrier + tracking (customer email: "on its way"). */
export const SubOrderShippedEventSchema = z.object({
  orderId: OrderIdSchema,
  subOrderId: SubOrderIdSchema,
  customerId: UserIdSchema,
});
export type SubOrderShippedEvent = z.infer<typeof SubOrderShippedEventSchema>;

/**
 * Who marked a sub-order DELIVERED: the shop (`VENDOR`) or the SLA job after `autoDeliverDays` with
 * no carrier confirmation (`SYSTEM`, G5) — the buyer copy differs ("not received yet?").
 */
export const SubOrderDeliverySourceSchema = z.enum(['VENDOR', 'SYSTEM']);
export type SubOrderDeliverySource = z.infer<typeof SubOrderDeliverySourceSchema>;

/**
 * `sub-order.delivered` — the parcel was marked delivered (customer: "confirm or report"). `source`
 * defaults to `VENDOR` so rows written before the field existed still parse.
 */
export const SubOrderDeliveredEventSchema = z.object({
  orderId: OrderIdSchema,
  subOrderId: SubOrderIdSchema,
  customerId: UserIdSchema,
  source: SubOrderDeliverySourceSchema.default('VENDOR'),
});
export type SubOrderDeliveredEvent = z.infer<typeof SubOrderDeliveredEventSchema>;

/** `sub-order.completed` — customer confirmed receipt or auto-complete; the payout hold starts. */
export const SubOrderCompletedEventSchema = z.object({
  orderId: OrderIdSchema,
  subOrderId: SubOrderIdSchema,
  vendorId: VendorIdSchema,
});
export type SubOrderCompletedEvent = z.infer<typeof SubOrderCompletedEventSchema>;

/**
 * `payout.released` — a sub-order's net went to the vendor wallet (T3.2); vendor owner email.
 * Order aggregate (aggregateId = the sub-order's orderId, which the worker reads from the DB).
 */
export const PayoutReleasedEventSchema = z.object({
  subOrderId: SubOrderIdSchema,
  vendorId: VendorIdSchema,
});
export type PayoutReleasedEvent = z.infer<typeof PayoutReleasedEventSchema>;

export const VENDOR_APPLICATION_AGGREGATE_TYPE = 'vendor-application';

/** `vendor.application.approved` — vendor + wallet + VENDOR_OWNER role created (aggregateId = applicationId). */
export const VendorApplicationApprovedEventSchema = z.object({
  applicationId: VendorApplicationIdSchema,
  vendorId: VendorIdSchema,
  userId: UserIdSchema,
});
export type VendorApplicationApprovedEvent = z.infer<typeof VendorApplicationApprovedEventSchema>;

/** `vendor.application.rejected` (aggregateId = applicationId). */
export const VendorApplicationRejectedEventSchema = z.object({
  applicationId: VendorApplicationIdSchema,
  userId: UserIdSchema,
});
export type VendorApplicationRejectedEvent = z.infer<typeof VendorApplicationRejectedEventSchema>;

export const VENDOR_INVITATION_AGGREGATE_TYPE = 'vendor-invitation';

/**
 * `vendor.invitation.created` (aggregateId = invitationId). UNLIKE every other payload this one
 * carries a secret: the raw invitation `token` (only its sha256 is stored in
 * `vendor_invitations`), needed for the `ADMIN_ORIGIN/invite?token=` email link. The worker must
 * scrub `token` from the row's payload once the email is sent (or the event is dead-lettered)
 * and must never log it.
 */
export const VendorInvitationCreatedEventSchema = z.object({
  invitationId: VendorInvitationIdSchema,
  vendorId: VendorIdSchema,
  email: z.string(),
  token: z.string().min(16),
});
export type VendorInvitationCreatedEvent = z.infer<typeof VendorInvitationCreatedEventSchema>;

export const CRM_CAMPAIGN_AGGREGATE_TYPE = 'crm-campaign';

/** `crm.campaign.scheduled` — campaign DRAFT → SCHEDULED (aggregateId = campaignId). */
export const CrmCampaignScheduledEventSchema = z.object({
  campaignId: CrmCampaignIdSchema,
  vendorId: VendorIdSchema,
});
export type CrmCampaignScheduledEvent = z.infer<typeof CrmCampaignScheduledEventSchema>;

export const VENDOR_WITHDRAWAL_AGGREGATE_TYPE = 'vendor-withdrawal';

/**
 * `vendor.withdrawal.paid` / `vendor.withdrawal.rejected` (aggregateId = withdrawalId, T11.1 G3):
 * a PLATFORM_ADMIN marked the withdrawal paid (bank transfer done) or rejected it (money back in
 * the wallet); the worker emails the shop owner.
 */
export const VendorWithdrawalEventSchema = z.object({
  withdrawalId: VendorWithdrawalIdSchema,
  vendorId: VendorIdSchema,
});
export type VendorWithdrawalEvent = z.infer<typeof VendorWithdrawalEventSchema>;
/**
 * `sub-order.accepted` — the shop accepted a paid sub-order (PAID → PROCESSING, plan 2026-11-30
 * G6: buyer notification). Order aggregate.
 */
export const SubOrderAcceptedEventSchema = z.object({
  orderId: OrderIdSchema,
  subOrderId: SubOrderIdSchema,
  customerId: UserIdSchema,
});
export type SubOrderAcceptedEvent = z.infer<typeof SubOrderAcceptedEventSchema>;

/**
 * `sub-order.refunded` — a whole sub-order became REFUNDED (shop reject, buyer cancel, SLA job or
 * admin refund; D12). The worker notifies the buyer and the shop and emails the buyer; the reason
 * is re-read from `SubOrder.refundReason`. Written next to `refund.requested` (which only exists
 * when money must move). Order aggregate.
 */
export const SubOrderRefundedEventSchema = z.object({
  orderId: OrderIdSchema,
  subOrderId: SubOrderIdSchema,
  customerId: UserIdSchema,
  vendorId: VendorIdSchema,
});
export type SubOrderRefundedEvent = z.infer<typeof SubOrderRefundedEventSchema>;

/**
 * `refund.succeeded` — the provider confirmed a refund (Refund PENDING → SUCCEEDED; written by
 * whichever settles it: the worker's refund handler, `reconcile-pending-refunds` or the API's
 * Stripe refund webhook). Buyer email. `subOrderId` null = order-level refund. Order aggregate.
 */
export const RefundSucceededEventSchema = z.object({
  refundId: RefundIdSchema,
  orderId: OrderIdSchema,
  subOrderId: SubOrderIdSchema.nullable(),
});
export type RefundSucceededEvent = z.infer<typeof RefundSucceededEventSchema>;

/** Event type → payload schema, for the dispatcher's handler table. */
export const OUTBOX_EVENT_SCHEMAS = {
  'order.created': OrderCreatedEventSchema,
  'payment.requested': PaymentRequestedEventSchema,
  'order.cancelled': OrderCancelledEventSchema,
  'order.paid': OrderPaidEventSchema,
  'refund.requested': RefundRequestedEventSchema,
  'sub-order.shipped': SubOrderShippedEventSchema,
  'sub-order.delivered': SubOrderDeliveredEventSchema,
  'sub-order.completed': SubOrderCompletedEventSchema,
  'payout.released': PayoutReleasedEventSchema,
  'vendor.application.approved': VendorApplicationApprovedEventSchema,
  'vendor.application.rejected': VendorApplicationRejectedEventSchema,
  'vendor.invitation.created': VendorInvitationCreatedEventSchema,
  'crm.campaign.scheduled': CrmCampaignScheduledEventSchema,
  'vendor.withdrawal.paid': VendorWithdrawalEventSchema,
  'vendor.withdrawal.rejected': VendorWithdrawalEventSchema,
  'sub-order.accepted': SubOrderAcceptedEventSchema,
  'sub-order.refunded': SubOrderRefundedEventSchema,
  'refund.succeeded': RefundSucceededEventSchema,
} as const;
export type OutboxEventType = keyof typeof OUTBOX_EVENT_SCHEMAS;
