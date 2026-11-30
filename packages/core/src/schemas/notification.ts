import { z } from 'zod';
import {
  NotificationAudienceSchema,
  NotificationTypeSchema,
  SubOrderRefundReasonSchema,
  SubOrderStatusSchema,
} from '../enums';
import {
  NotificationIdSchema,
  OrderIdSchema,
  SubOrderIdSchema,
  VendorIdSchema,
  VendorWithdrawalIdSchema,
} from '../ids';
import { PageQuerySchema } from './common';
import { IsoDateTimeSchema } from './datetime';

/**
 * What an ORDER notification reports (plan 2026-11-30 G6):
 * - buyer (`audience` CUSTOMER): `ORDER_PAID` (payment confirmed, one per order) and
 *   `SUB_ORDER_STATUS` (a sub-order moved: accepted, shipped, delivered, completed, refunded —
 *   `status`, plus `reason` when refunded before fulfilment);
 * - shop owner + staff (`audience` VENDOR): `NEW_ORDER` (a sub-order was paid), `ACCEPT_DEADLINE_SOON`
 *   (one reminder before the accept deadline) and `SUB_ORDER_REFUNDED` (rejected, cancelled by the
 *   buyer, SLA or admin refund — `reason` when there is one).
 *
 * A PAYOUT notification (shop owner only, `audience` VENDOR, T11.1 G3) reports a withdrawal:
 * `WITHDRAWAL_PAID` (transferred) or `WITHDRAWAL_REJECTED` (rejected or transfer failed; the money is
 * back in the wallet) — `withdrawalId`.
 */
export const NotificationEventSchema = z.enum([
  'ORDER_PAID',
  'SUB_ORDER_STATUS',
  'NEW_ORDER',
  'ACCEPT_DEADLINE_SOON',
  'SUB_ORDER_REFUNDED',
  'WITHDRAWAL_PAID',
  'WITHDRAWAL_REJECTED',
]);
export type NotificationEvent = z.infer<typeof NotificationEventSchema>;

/** Structured payload of a non-CRM notification (`Notification.data`); ids only, no PII. */
export const NotificationDataSchema = z.object({
  event: NotificationEventSchema,
  orderId: OrderIdSchema.optional(),
  subOrderId: SubOrderIdSchema.optional(),
  status: SubOrderStatusSchema.optional(),
  reason: SubOrderRefundReasonSchema.optional(),
  withdrawalId: VendorWithdrawalIdSchema.optional(),
});
export type NotificationData = z.infer<typeof NotificationDataSchema>;

/**
 * In-app notification (`GET /v1/me/notifications`). `vendorId` is set for shop (CRM) messages and
 * for vendor-audience order notifications (the shop the order belongs to). `title` / `body` are
 * rendered in the recipient's locale when written. `linkPath` is relative to the surface of the
 * `audience`: a storefront path for CUSTOMER (e.g. `/account/orders/…`), a vendor-portal path for
 * VENDOR (e.g. `/vendor/orders/…`), never an absolute URL.
 */
export const NotificationSchema = z.object({
  id: NotificationIdSchema,
  type: NotificationTypeSchema,
  audience: NotificationAudienceSchema,
  vendorId: VendorIdSchema.nullable(),
  title: z.string().max(200),
  body: z.string().max(2000),
  linkPath: z
    .string()
    .max(500)
    .regex(/^\/(?!\/)[^\s]*$/)
    .nullable(),
  /** Null for CRM messages (and any row whose payload no longer parses). */
  data: NotificationDataSchema.nullable(),
  readAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
});
export type Notification = z.infer<typeof NotificationSchema>;

export const UnreadCountSchema = z.object({ count: z.number().int().nonnegative() });
export type UnreadCount = z.infer<typeof UnreadCountSchema>;

/**
 * `?audience=` of the notification endpoints: the storefront asks for CUSTOMER, the vendor portal
 * for VENDOR; absent = every notification of the user.
 */
export const NotificationAudienceQuerySchema = z.object({
  audience: NotificationAudienceSchema.optional(),
});
export type NotificationAudienceQuery = z.infer<typeof NotificationAudienceQuerySchema>;

/** Query of `GET /v1/me/notifications` (cursor page + optional audience). */
export const NotificationListQuerySchema = PageQuerySchema.extend(
  NotificationAudienceQuerySchema.shape,
);
export type NotificationListQuery = z.infer<typeof NotificationListQuerySchema>;
