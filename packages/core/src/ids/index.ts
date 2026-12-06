import { z } from 'zod';

/**
 * Nominal ("branded") type: `Brand<string, 'OrderId'>` is a string that cannot be
 * passed where a `Brand<string, 'UserId'>` is expected. Built on Zod's brand marker so
 * `XxxIdSchema.parse(raw)` returns exactly this type — no casts needed anywhere.
 */
export type Brand<T, Name extends string> = T & z.$brand<Name>;

/**
 * Canonical ULID as produced by the `ulid` package: 26 chars of uppercase Crockford
 * base32 (no I, L, O, U), first char 0-7 so the 48-bit timestamp cannot overflow.
 * Lowercase is rejected on purpose — IDs are compared as plain text in Postgres.
 */
export const ULID_REGEX = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

export const UlidSchema = z.string().regex(ULID_REGEX, { message: 'Invalid ULID' });
export type Ulid = z.infer<typeof UlidSchema>;

export const UserIdSchema = UlidSchema.brand<'UserId'>();
export type UserId = z.infer<typeof UserIdSchema>;

export const OAuthIdentityIdSchema = UlidSchema.brand<'OAuthIdentityId'>();
export type OAuthIdentityId = z.infer<typeof OAuthIdentityIdSchema>;

export const AddressIdSchema = UlidSchema.brand<'AddressId'>();
export type AddressId = z.infer<typeof AddressIdSchema>;

export const VendorIdSchema = UlidSchema.brand<'VendorId'>();
export type VendorId = z.infer<typeof VendorIdSchema>;

export const VendorApplicationIdSchema = UlidSchema.brand<'VendorApplicationId'>();
export type VendorApplicationId = z.infer<typeof VendorApplicationIdSchema>;

export const WalletIdSchema = UlidSchema.brand<'WalletId'>();
export type WalletId = z.infer<typeof WalletIdSchema>;

export const CategoryIdSchema = UlidSchema.brand<'CategoryId'>();
export type CategoryId = z.infer<typeof CategoryIdSchema>;

export const ProductIdSchema = UlidSchema.brand<'ProductId'>();
export type ProductId = z.infer<typeof ProductIdSchema>;

export const ProductVariantIdSchema = UlidSchema.brand<'ProductVariantId'>();
export type ProductVariantId = z.infer<typeof ProductVariantIdSchema>;

export const ProductImageIdSchema = UlidSchema.brand<'ProductImageId'>();
export type ProductImageId = z.infer<typeof ProductImageIdSchema>;

export const CartIdSchema = UlidSchema.brand<'CartId'>();
export type CartId = z.infer<typeof CartIdSchema>;

export const CartItemIdSchema = UlidSchema.brand<'CartItemId'>();
export type CartItemId = z.infer<typeof CartItemIdSchema>;

export const OrderIdSchema = UlidSchema.brand<'OrderId'>();
export type OrderId = z.infer<typeof OrderIdSchema>;

export const SubOrderIdSchema = UlidSchema.brand<'SubOrderId'>();
export type SubOrderId = z.infer<typeof SubOrderIdSchema>;

export const OrderItemIdSchema = UlidSchema.brand<'OrderItemId'>();
export type OrderItemId = z.infer<typeof OrderItemIdSchema>;

export const ShippingMethodIdSchema = UlidSchema.brand<'ShippingMethodId'>();
export type ShippingMethodId = z.infer<typeof ShippingMethodIdSchema>;

export const PaymentIdSchema = UlidSchema.brand<'PaymentId'>();
export type PaymentId = z.infer<typeof PaymentIdSchema>;

export const LedgerEntryIdSchema = UlidSchema.brand<'LedgerEntryId'>();
export type LedgerEntryId = z.infer<typeof LedgerEntryIdSchema>;

export const CouponIdSchema = UlidSchema.brand<'CouponId'>();
export type CouponId = z.infer<typeof CouponIdSchema>;

export const CouponRedemptionIdSchema = UlidSchema.brand<'CouponRedemptionId'>();
export type CouponRedemptionId = z.infer<typeof CouponRedemptionIdSchema>;

export const ReviewIdSchema = UlidSchema.brand<'ReviewId'>();
export type ReviewId = z.infer<typeof ReviewIdSchema>;

export const OutboxEventIdSchema = UlidSchema.brand<'OutboxEventId'>();
export type OutboxEventId = z.infer<typeof OutboxEventIdSchema>;

export const PlatformSettingsIdSchema = UlidSchema.brand<'PlatformSettingsId'>();
export type PlatformSettingsId = z.infer<typeof PlatformSettingsIdSchema>;

export const RefundIdSchema = UlidSchema.brand<'RefundId'>();
export type RefundId = z.infer<typeof RefundIdSchema>;

export const VendorInvitationIdSchema = UlidSchema.brand<'VendorInvitationId'>();
export type VendorInvitationId = z.infer<typeof VendorInvitationIdSchema>;

export const ZaloAccountIdSchema = UlidSchema.brand<'ZaloAccountId'>();
export type ZaloAccountId = z.infer<typeof ZaloAccountIdSchema>;

export const ZaloMessageTemplateIdSchema = UlidSchema.brand<'ZaloMessageTemplateId'>();
export type ZaloMessageTemplateId = z.infer<typeof ZaloMessageTemplateIdSchema>;

export const ZaloMessageIdSchema = UlidSchema.brand<'ZaloMessageId'>();
export type ZaloMessageId = z.infer<typeof ZaloMessageIdSchema>;

/** Id of one QR login attempt (`POST /v1/vendor/zalo/login-requests`); lives only in Redis. */
export const ZaloLoginIdSchema = UlidSchema.brand<'ZaloLoginId'>();
export type ZaloLoginId = z.infer<typeof ZaloLoginIdSchema>;

/** `Idempotency-Key` header value (Golden Rule #3) — a client-generated ULID. */
export const IdempotencyKeySchema = UlidSchema.brand<'IdempotencyKey'>();
export type IdempotencyKey = z.infer<typeof IdempotencyKeySchema>;

export const VendorCustomerNoteIdSchema = UlidSchema.brand<'VendorCustomerNoteId'>();
export type VendorCustomerNoteId = z.infer<typeof VendorCustomerNoteIdSchema>;

export const CrmCampaignIdSchema = UlidSchema.brand<'CrmCampaignId'>();
export type CrmCampaignId = z.infer<typeof CrmCampaignIdSchema>;

export const CrmMessageIdSchema = UlidSchema.brand<'CrmMessageId'>();
export type CrmMessageId = z.infer<typeof CrmMessageIdSchema>;

export const CrmAutomationIdSchema = UlidSchema.brand<'CrmAutomationId'>();
export type CrmAutomationId = z.infer<typeof CrmAutomationIdSchema>;

export const NotificationIdSchema = UlidSchema.brand<'NotificationId'>();
export type NotificationId = z.infer<typeof NotificationIdSchema>;

export const CrmConsentEventIdSchema = UlidSchema.brand<'CrmConsentEventId'>();
export type CrmConsentEventId = z.infer<typeof CrmConsentEventIdSchema>;
export const LiveSessionIdSchema = UlidSchema.brand<'LiveSessionId'>();
export type LiveSessionId = z.infer<typeof LiveSessionIdSchema>;

export const VendorWithdrawalIdSchema = UlidSchema.brand<'VendorWithdrawalId'>();
export type VendorWithdrawalId = z.infer<typeof VendorWithdrawalIdSchema>;

export const VendorTaxWithholdingIdSchema = UlidSchema.brand<'VendorTaxWithholdingId'>();
export type VendorTaxWithholdingId = z.infer<typeof VendorTaxWithholdingIdSchema>;
/** One row of the append-only audit log (`audit_logs`, decision G10). */
export const AuditLogIdSchema = UlidSchema.brand<'AuditLogId'>();
export type AuditLogId = z.infer<typeof AuditLogIdSchema>;

/** A login session = one refresh-token family (Redis only, `GET /v1/me/sessions`). */
export const SessionIdSchema = UlidSchema.brand<'SessionId'>();
export type SessionId = z.infer<typeof SessionIdSchema>;
