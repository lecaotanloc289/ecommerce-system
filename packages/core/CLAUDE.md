# @repo/core

Domain layer: Zod schemas + `z.infer` types, Money utility, branded IDs, enums, error catalog.
Pure TypeScript + `zod` — runs in browser and Node. Never imports `@repo/db`, `apps/*` or `server`.

## Layout

| Path            | Subpath export         | What                                                                                                                                                                                                                                                                                      |
| --------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/money/`    | `@repo/core/money`     | `of`, `zero`, `add`, `subtract`, `sum`, `multiply`, `applyBps`, `allocate`, `divide`, `compare`, `equals`, …                                                                                                                                                                              |
| `src/ids/`      | `@repo/core/ids`       | `Brand<T, Name>`, `UlidSchema`, `XxxIdSchema` / `XxxId` per entity (incl. `AuditLogId`, `SessionId` = refresh-token family), `IdempotencyKeySchema`                                                                                                                                       |
| `src/enums/`    | `@repo/core/enums`     | `XxxSchema` + `Xxx` (type and value object, e.g. `Role.CUSTOMER`) mirroring every Prisma enum                                                                                                                                                                                             |
| `src/pricing/`  | `@repo/core/pricing`   | `priceOrder`, `evaluateCoupon`, `couponDiscount`, `resolveCommissionBps`, `computePayoutPostings`, `refundAmount`, `refundPostings`, `computeTaxWithholding` / `taxWithholdingPostings` (G2), `withdrawal*Postings` (G3) — pure checkout/payout/refund/withdrawal money math (D5-D8, D12) |
| `src/orders/`   | `@repo/core/orders`    | `deriveOrderStatus` (Order status from its sub-orders, D11); `subOrderPaid`, `subOrderNet`, `computeEscrowInPostings`, `computeRefundPostings` (escrow ledger pairs, D3/D7/D12); sub-order state machine `canTransition` / `assertTransition`; SLA `subOrderSlaDeadline`                  |
| `src/crm/`      | `@repo/core/crm`       | `classifyCustomer`, `assertCrmTemplate` / `findLink` (NFKC-normalised link detection), `renderCrmTemplate`, `assertCrmCouponCode`, `deriveUnsubscribeToken` / `hashUnsubscribeToken` (WebCrypto HMAC, browser + Node safe)                                                                |
| `src/errors/`   | `@repo/core/errors`    | `ERROR_CODES`, `ERROR_HTTP_STATUS`, `ErrorResponseSchema`, `DomainError`                                                                                                                                                                                                                  |
| `src/schemas/*` | `@repo/core/schemas/*` | one file per area (incl. `crm`, `notification`, `live`) — see "Schemas" below                                                                                                                                                                                                             |
| `src/calendar/` | `@repo/core/calendar`  | `lunarToSolar` (VN lunar calendar, UTC+7), `SEASONAL_EVENTS` + `getActiveSeasonalEvent` / `getSeasonalCalendar` / `getUpcomingSeasonalEvents`, `vietnamToday`                                                                                                                             |

The root export (`@repo/core`) re-exports everything; Money helpers are namespaced there:
`const m: Money = Money.of(150_000, 'VND')`. Every export (root and subpaths) resolves to `dist/`, built
by tsup with `splitting` so all entries share one copy of each module (`instanceof DomainError` works
whichever path it was imported from). Consumers need `@repo/core` built first (turbo `^build`).

## Schemas

Read shapes use Money, ISO-datetime strings and branded ids. Input shapes never carry `price`,
`vendorId`, `userId` or `role`. Each entry is `XxxSchema` + `Xxx` type.

- `money`, `common`: `Money`, `NonNegativeMoney`; `Slug`, `HttpUrl`. `datetime`: `IsoDateTime` (UTC ISO string on the wire).
- `address`: `AddressInput` (create), `AddressUpdate` (partial PATCH body), `AddressParams`, `Address`, `CountryCode`, `Phone`. `category`, `product`: `Category`, `CategoryTranslation`, `Product`, `ProductVariant`, `ProductImage`, `VariantAttributes`, `MaxPerCustomerSchema` (vendor-set purchase limit of a product per customer, all variants together, 1..`MAX_PER_CUSTOMER_LIMIT` = 999; shapes carry it `nullable`, null = no limit — decision H12).
- `cart`, `checkout`: `CartLineInput`, `CartLine` (+ `lineTotal`, `unavailable`, `maxPerCustomer`), `Cart` (grouped by vendor via `CartVendorGroup`), `CartQuery`, `CartItemSet`, `CartMergeInput`, `CartMergeResult` / `CartMergeAdjustment` (`CLAMPED` also = cut to the product's limit), `CartShippingOptions`, `Checkout`, `CouponCode` (trim + uppercase: case-insensitive codes). Abuse bounds of checkout (not tunables): `MAX_OPEN_UNPAID_ORDERS` (3 unpaid orders held at once → 409 `checkout.error.too-many-unpaid-orders {limit}`) and, decision H12, `MAX_UNPAID_ORDERS_PER_DAY` (5) per rolling `UNPAID_ORDERS_WINDOW_MS` (24 h) — unpaid = AWAITING_PAYMENT or CANCELLED without a CONFIRMED / REFUNDED payment → 409 `checkout.error.too-many-recent-unpaid-orders {limit, retryAt}`; a product's `maxPerCustomer` → 409 `checkout.error.purchase-limit-exceeded {productId, limit, alreadyOrdered}` (cart: `cart.error.purchase-limit-exceeded {variantId, productId, limit}`).
- `me`: `TokenResponse`, `MeResponse` (moved from the server; `termsAcceptedVersion` = last accepted terms version, null = never), `ProfileUpdate`.
- `account` (T11.4, decision G7): `TERMS_VERSION` / `SELLER_AGREEMENT_VERSION` (dated strings — bump on a material legal change; the storefront then asks again and checkout answers 409 `terms.error.not-accepted`), `AcceptTerms {version}` (another version → 409 `terms.error.version-mismatch`), `SellerAgreementVersion`, `AccountDelete {confirm: true}`, `AccountExport` (the caller's personal data: profile, OAuth identities, roles, addresses, cart items, `Order[]`, `zaloOptInOrderIds`, payments (attempts incl. `clientIp`), refunds, coupon redemptions, reviews, notifications, vendor preferences, consent events, vendor applications with masked KYC numbers). Errors `auth.error.account-banned` (403), `account.error.open-orders` / `owns-vendor` / `pending-vendor-application` / `platform-role` (409), `terms.error.*` (409).
- `upload`: `UploadPurpose`, `UploadKey`, `PresignRequest`, `PresignResponse`. Clients send upload **keys**, never URLs (D13).
- `vendor`: `VendorPublic`, `VendorApplicationCreate` (KYC + the proposed shop `displayName` / `slug`, both required, + `sellerAgreementVersion` — the accepted `SELLER_AGREEMENT_VERSION`), `VendorApplication` (`displayName` / `slug` / `sellerAgreementVersion` nullable: applications older than the columns have none; `businessLicenseKey` / `nationalIdKey` null once the KYC data was erased with the applicant's account, G7), `VendorReject`, `VendorApprove {slug, displayName}` (the final values; the application only proposes), `VendorApplicationMe {latest, history}`, `VendorApplicationListQuery` (+ `status`), `VendorApplicationListItem` / `ListPage` (KYC numbers masked: `taxIdMasked`, …; proposed `displayName` / `slug` unmasked), `VendorApplicationDetail` (full + presigned document URLs, null when erased), `VendorApplicationReviewResult` (list item + `vendorId`). Document keys map to DB `businessLicenseUrl` / `nationalIdUrl`.
- `order`: `Order`, `SubOrder`, `VendorSubOrder` (adds commission + net), `OrderItem` (`productId` + `productSlug`: current slug in the reader locale, vi fallback, null without translation — for review links)`, `OrderSummary`+`OrderSummaryPage`, `ShippingAddressSnapshot`, `PaymentSession` (`redirectUrl`null until the worker creates the session),`PaymentRetry` (`{ provider? }`body of a new payment attempt),`SubOrderShip`; vendor fulfilment reads `VendorSubOrderStatus`(statuses a vendor may see: PAID..COMPLETED + REFUNDED),`VendorSubOrderQuery`(page +`status`), `VendorSubOrderPage`. Order lifecycle (T11.2, G5): `SubOrder.refundReason` (`SubOrderRefundReason`| null) +`refundNote`; `VendorSubOrder.slaDeadline` (`SubOrderSlaDeadline {kind: ACCEPT | SHIP | AUTO_DELIVER, dueAt}`| null); bodies`SubOrderReject {reason: VendorRejectReason, note?}`and`SubOrderCancel {reason: CustomerCancelReason, note?}`(note trimmed, ≤`SUB_ORDER_REFUND_NOTE_MAX_LENGTH`500, blank = absent, required for`\*\_OTHER`).
- `outbox`: payload schemas of `outbox_events` rows (ids only; `aggregateType` = `ORDER_AGGREGATE_TYPE` `'order'`, `aggregateId` = orderId) — `OrderCreatedEvent {orderId, customerId}`, `PaymentRequestedEvent {orderId, paymentId, provider, attemptNo}`, `OrderCancelledEvent {orderId, customerId, reason: OrderCancelReason}` (`CUSTOMER` / `PAYMENT_EXPIRED`), `SubOrderShippedEvent {orderId, subOrderId, customerId}`, `SubOrderDeliveredEvent {orderId, subOrderId, customerId, source: SubOrderDeliverySource}` (`VENDOR` = the shop, `SYSTEM` = SLA auto-deliver; defaults to `VENDOR` so older rows parse), `SubOrderCompletedEvent {orderId, subOrderId, vendorId}` (`sub-order.shipped` / `.delivered` / `.completed`, order aggregate), `OrderPaidEvent {orderId, customerId}` (`order.paid`), `PayoutReleasedEvent {subOrderId, vendorId}` (`payout.released`, T3.2, order aggregate; the worker emails the vendor owner), `RefundRequestedEvent {refundId, orderId, subOrderId}` (worker calls the provider refund; skip unless the Refund is PENDING; `subOrderId` is `null` for an order-level refund of a duplicate payment), `VendorApplicationApprovedEvent {applicationId, vendorId, userId}`, `VendorApplicationRejectedEvent {applicationId, userId}` (`aggregateType` = `VENDOR_APPLICATION_AGGREGATE_TYPE` `'vendor-application'`, `aggregateId` = applicationId); Order lifecycle (T11.2): `SubOrderAcceptedEvent {orderId, subOrderId, customerId}` (`sub-order.accepted`), `SubOrderRefundedEvent {orderId, subOrderId, customerId, vendorId}` (`sub-order.refunded`, every whole-sub-order refund), `RefundSucceededEvent {refundId, orderId, subOrderId | null}` (`refund.succeeded`, buyer email). `OUTBOX_EVENT_SCHEMAS` maps event type → schema for the worker. Add new event types here.
- `shipping-method`: `ShippingMethod`, `ShippingMethodInput`.
- `crm`: vendor CRM contracts — `CrmCustomerSummary` / `CrmCustomerDetail` (+ pages), `CrmSegmentCounts`, `CrmAutomation`, `CrmCampaign` (+ create / update / schedule / cancel bodies, `CrmCampaignPreview`), `CrmAudienceFilter`, `CrmTemplateText`, `CrmCouponCode`, `CrmTag`, `VendorPreference` / `UpdateVendorPreference`, `Unsubscribe` (token length `UNSUBSCRIBE_TOKEN_LENGTH`); `CRM_*` limits (template, tag, note, campaign look-ahead).
- `notification`: `Notification` (+ `type`: `NotificationType` CRM / ORDER / PAYOUT / SYSTEM, `audience`: `NotificationAudience` CUSTOMER / VENDOR, `data`: `NotificationData` `{event, orderId?, subOrderId?, status?, reason?, withdrawalId?}` — `NotificationEvent` ORDER_PAID / SUB_ORDER_STATUS / NEW_ORDER / ACCEPT_DEADLINE_SOON / SUB_ORDER_REFUNDED (ORDER) and WITHDRAWAL_PAID / WITHDRAWAL_REJECTED (PAYOUT, T11.1); null for CRM), `UnreadCount`, `NotificationAudienceQuery` / `NotificationListQuery` (`?audience=`, plan 2026-11-30 G6).
- `coupon`: `CouponInput`, `Coupon` — a union on `discountType`: FIXED carries `discount: Money`, PERCENT carries `discountBps` (basis points, 1..10000). Scope comes from the endpoint, not the body.
- `review`: `ReviewCreateBody` (`{subOrderId, rating, body?}`, body of `POST /v1/products/:id/reviews`), `ReviewCreate` (+ `productId`), `Review`, `RatingSummary` (`average` is null when there are no reviews), `ReviewPage` (`PageSchema(Review)` + `summary`), `REVIEW_BODY_MAX_LENGTH`, `maskAuthorName(name)` (public author display: first word + last-word initial, "Nguyễn Văn An" → "Nguyễn A.").
- `catalog`: public catalog queries/reads — `CatalogLocale` (`vi|en`), `LocaleQuery`, `ProductListQuery`, `SearchQuery`, `VendorProductsQuery`, `CategoryTree`/`CategoryNode` (recursive), `CategoryDetail`, `ProductSummary`(+`Page`), `ProductDetail` (+ `maxPerCustomer`, null = no limit), `VendorDetail`.
- `platform-settings`: `PlatformSettingsPublic`, `PlatformSettings`, `PlatformSettingsUpdate` (partial, non-empty). Order SLA windows (G5): `vendorAcceptHours` / `vendorShipHours` (1..720), `autoDeliverDays` (1..365).
- `seasonal-event` (H8): `SeasonalEventPublic {eventId, categories: SeasonalEventCategory {id, name, slug}[]}` + `SeasonalEventPublicList` (enabled events only), console `SeasonalEventSetting {eventId, isEnabled, categoryIds, updatedAt | null}` (null = defaults, no stored row) + `SeasonalEventSettingList`, `SeasonalEventParams {eventId}`, PUT body `SeasonalEventSettingUpdate {isEnabled, categoryIds}` (distinct ids, at most `SEASONAL_EVENT_MAX_CATEGORIES` = 8). Event ids come from `calendar/` (`SeasonalEventIdSchema`).
- `platform-admin` (T3.4): list queries (`PlatformVendorListQuery`, `PlatformProductListQuery`, `PlatformOrderListQuery`, `PlatformUserListQuery` — page + filters + trimmed `q`, blank = absent), reads `PlatformVendor`, `PlatformProduct`, `PlatformOrderSummary`, `PlatformOrderDetail` (`Order` + customer + `PlatformPayment` (no raw payload / redirect URL) + `LedgerEntry[]` + `Refund[]`), `PlatformUser` (distinct `roles`, `status` ACTIVE / BANNED / DELETED), each with a `…Page`; `PlatformUserDetail` (+ ban fields, deletion time, terms acceptance, `orderCount`, `ownedVendors`); bodies `PlatformVendorSuspend` / `PlatformProductBlock` / `PlatformUserBan` (`{reason}`), `PlatformRoleGrant {role}`; `PlatformRole` = `PLATFORM_STAFF | PLATFORM_ADMIN`.
- `wallet`: `Wallet`, `LedgerEntry` (signed `amount`), `LedgerEntryPage`, `VendorWallet` (`Wallet` + `pending: Money[]`, one per currency). `refund`: `RefundCreate` (reason only — whole sub-order, or whole duplicate payment), `Refund` (`subOrderId` null = order-level refund of a duplicate payment), `RefundListQuery` (page + `status`), `RefundListItem` (`Refund` + `orderId` + `vendorId`, null for an order-level refund) + `RefundPage`; `DuplicatePayment` (`id`, `orderId`, `attemptNo`, `provider`, `amount`, `providerTxnId`, `confirmedAt`) + `DuplicatePaymentListQuery` (page) + `DuplicatePaymentPage` — CONFIRMED duplicate payments waiting for an order-level refund (plan 2026-11-26 T8.4).
- `vendor-invitation`: `VendorInvitationCreate` (email lowercased), `VendorInvitation` (+ derived `status`: `VendorInvitationStatus`), `VendorInvitationPage`, `VendorInvitationAccept`, `VendorInvitationAcceptResult {vendorId}`, `VendorStaffMember`. Outbox `VendorInvitationCreatedEvent {invitationId, vendorId, email, token}` (`VENDOR_INVITATION_AGGREGATE_TYPE`) carries the raw token — the worker must scrub it after sending.
- `zalo`: automated Zalo messages — `ZALO_TEMPLATE_PLACEHOLDERS` + `findUnknownZaloPlaceholder` / `renderZaloTemplate` (`{{name}}`, unknown left verbatim), `formatOrderCode` (`#` + last 8 of the order id), `ZALO_STATUS_EVENTS` / `zaloEventForSubOrderStatus`; `ZaloTemplateUpsert` / `ZaloTemplate` / `ZaloTemplateList` / `ZaloTemplateParams`; `ZaloAccount(Response)`; QR login `ZaloLoginStart` / `ZaloLoginParams` / `ZaloLoginState` (PENDING → QR_READY → SCANNED → SUCCESS | EXPIRED | DECLINED | FAILED) and the API↔worker Redis contract `ZaloLoginRecord`, `ZALO_LOGIN_QUEUE_KEY`, `zaloLoginKey`, `ZALO_LOGIN_TTL_SECONDS`; message log `ZaloMessage` / `ZaloMessagePage` / `ZaloMessageListQuery`, `ZaloSkipReason` (`customer-deleted`: the API skips a deleted customer's PENDING messages). `Checkout.zaloOptIn` (default false).
- `product-admin`: `ProductUpsert` (both locales, variants, images by id-or-key, `categoryIds`, `maxPerCustomer` 1..999 or null — absent = null, so a PUT without it clears the limit; stated in its `.describe()`, which reaches the OpenAPI / SDK), `VendorProductStatus` (no `BLOCKED`); vendor-side reads `VendorProduct` (raw vi + en translations, variants with `stockOnHand` / `stockReserved`, `status`, `blockedReason`, `maxPerCustomer`), `VendorProductSummary` + `VendorProductPage`, `VendorProductQuery` (page + `status`), `VendorProductVariant`, `VariantStockUpdate` (absolute `stockOnHand`). `basePrice` in an upsert only carries the currency: the server stores MIN(variant price).
- `payout` (T11.1, G2 / G3; owner + platform admin only): `BankAccountNumber` (digits, 6..24), `VendorBankAccountUpsert` (PUT body), `VendorBankAccount` (`accountNumberMasked`, `verifiedAt` null = unverified) + `VendorBankAccountResponse {bankAccount | null}`, platform `PlatformVendorBankAccount` (full number, for verification) + `…Response`, `BankAccountVerify {updatedAt}` (the version the admin checked), `VendorTaxpayerTypeUpdate`, `BankAccountStatus` (NONE / UNVERIFIED / VERIFIED); withdrawals `WithdrawalCreate {amount}` (positive integer), `VendorWithdrawal` (bank snapshot masked) + `VendorWithdrawalListQuery` / `Page`, `PlatformWithdrawal` (+ shop, actor ids) + `PlatformWithdrawalListQuery` (`status`, `vendorId`) / `Page`, `WithdrawalExportQuery` (`status`, default APPROVED), `WithdrawalReject {reason}`, `WithdrawalMarkPaid {transferReference}`, `WithdrawalTransferFailed {reason, nothingTransferred: true}` (APPROVED whose bank transfer failed); tax report `TaxWithholdingReportQuery {from, to}` (ISO dates, Vietnam days, inclusive, ≤ `TAX_REPORT_MAX_DAYS` = 366), `TaxWithholdingReportRow` (shop + taxpayer type + currency: count, base, vat, pit, total), `TaxWithholdingTotal` (per currency), `TaxWithholdingReport`. `PlatformVendor` carries `taxpayerType` (nullable: null = not confirmed, payouts held) + `bankAccountStatus`; `PlatformSettings` / `PlatformSettingsUpdate` carry `vatWithholdBps` / `pitWithholdBps` (update: 0..`MAX_WITHHOLD_BPS` = 1000) and `minWithdrawal: Money`. Outbox `vendor.withdrawal.paid` / `.rejected` `{withdrawalId, vendorId}` (`VENDOR_WITHDRAWAL_AGGREGATE_TYPE` `'vendor-withdrawal'`).
- `catalog-admin` (plan 2026-11-30 T11.3): `CommissionBps` (0..10000); categories — `CategoryLocaleText {name, slug}`, `PlatformCategoryCreate` (`translations {vi, en}` both required + `commissionBpsOverride` + `parentId`, default root), `PlatformCategoryUpdate` (translations + override; parent / order move separately), `PlatformCategoryMove {parentId, position}`, console read `PlatformCategory` (raw vi / en texts, `null` when missing; `productCount`, `archivedAt`) + `PlatformCategoryList`; `PlatformVendorCommission {commissionBpsOverride | null}`; shop profile — `VendorProfile` (logo, banner, description, `returnPolicy` / `shippingPolicy` as `LocalizedText {vi, en}`, `supportHours`), `VendorProfileUpdate` (blank text → `null`; `logoKey` / `bannerKey` upload keys: omitted = keep, `null` = remove; no slug). `VendorDetail` (public shop page) adds `bannerUrl`, `returnPolicy`, `shippingPolicy` (resolved to the locale, en → vi fallback) and `supportHours`. Upload purpose `vendor-banner` (media, vendor users).
- `coupon` admin (T11.3): `CouponStatus` (`ACTIVE` / `SCHEDULED` / `EXPIRED` / `DISABLED`, derived on read by `couponStatus(coupon, now)`, never stored), `CouponAdmin` (`Coupon` + `status` + timestamps) + `CouponAdminPage`, `CouponListQuery` (page + `status` + `q` code substring), `CouponStats {redemptionCount, customerCount, discountTotals: Money[], lastRedeemedAt}`, `CouponDetail {coupon, stats}`. Create / replace body stays `CouponInput`.
- `price-preview` (T11.3): `PricePreviewRequest` (= `Checkout` picked to `items`, `shippingMethodIds`, `couponCodes`), `PricePreview` (`currency`, per-vendor `subOrders` {subtotal, shipping, vendorDiscount, platformDiscount, total}, redeemed `coupons` {code, scope, vendorId, discount}, order totals — no commission).
- `mfa` (T11.5, G9): admin TOTP 2FA — `MfaSessionState` (`enroll` / `pending` / `verified`: the access token's `mfa` claim), `MfaStatus`, `MfaEnrollment {secret, otpauthUri}`, `MfaTotpBody {code}` (6 digits, enrolment confirm), `MfaChallenge {code}` (a TOTP **or** recovery code: verify / disable / regenerate), `MfaEnrollmentResult {token, recoveryCodes}`, `MfaRecoveryCodes`, `MfaReset {reason}` / `MfaResetResult {revokedSessions}`; helpers `isTotpCode`, `isRecoveryCode`, `normalizeRecoveryCode` (uppercase, no spaces / hyphens); constants `MFA_TOTP_DIGITS`, `MFA_RECOVERY_CODE_COUNT` (10), `MFA_RECOVERY_CODE_ALPHABET` (no 0 O 1 I L), `MFA_MAX_FAILED_ATTEMPTS` (5), `MFA_LOCKOUT_SECONDS` (900), `MFA_TOTP_ISSUER` — security constants, not business tunables.
- `session` (T11.5): `UserSession` (one refresh-token family: `id` = `SessionId`, `app` (`SessionApp` web / admin), times, `ip`, `userAgent`, `mfaVerified`, `current`; legacy sessions have null metadata), `UserSessionList`, `UserSessionParams`, `RevokeSessionsResult {revoked}`.
- `audit-log` (T11.5, G10): `AuditLog` (`AuditLogId`, actor id / name / email (null in a shop's own view), `actorRoles`, `vendorId`, `action`, target, `requestId`, `ip` (null in a shop's view), redacted `metadata` record) + `AuditLogPage`; queries `AuditLogListQuery` (platform: actor, action prefix, vendor, target, `from` / `to` with offset) and `VendorAuditLogListQuery` (actor, action, time); blank text filters are absent, `from` after `to` → invalid.
- `analytics` (G11, plan 2026-11-30 T11.6): reports computed on read, one currency per response, days in `ANALYTICS_TIME_ZONE` (`Asia/Ho_Chi_Minh`) as `YYYY-MM-DD` (`AnalyticsDate`). Query `AnalyticsQuery {from?, to?, currency?}` / `AnalyticsTopQuery` (+ `limit` 1..`ANALYTICS_TOP_MAX_LIMIT` default 10, `locale`); every read extends `AnalyticsRange {from, to, timeZone, currency}`: `PlatformAnalyticsSummary`, `PlatformAnalyticsTimeseries` (`PlatformAnalyticsPoint[]`, zero-filled), `PlatformTopVendors`, `PlatformTopCategories`, `PlatformQueueCounts`, `VendorAnalyticsSummary` (`earnings: VendorEarnings | null` — null for staff), `VendorAnalyticsTimeseries`, `VendorTopProducts`, `VendorSubOrderCounts` (one count per `VendorSubOrderStatus`). Helpers: `resolveAnalyticsRange(query, now)` (defaults: last `ANALYTICS_DEFAULT_RANGE_DAYS` = 30 days up to today in Vietnam; `from > to` or > `ANALYTICS_MAX_RANGE_DAYS` = 366 days → 422 `common.error.validation-failed {field: 'from', reason: 'after-to' | 'range-too-long'}`), `analyticsDays`, `addCalendarDays`, `calendarDaysBetween`, `vietnamTodayIso`. Metric definitions: server `CLAUDE.md` "Analytics".

## Pricing (`src/pricing`)

Pure functions, no I/O, `now` passed in; same-currency only. Rules (D5-D8): coupons discount **item subtotals only**
(never shipping); one vendor coupon per vendor, only on that vendor's sub-order; PERCENT floor-rounded, FIXED
capped at base; platform coupons apply sequentially on the items total after vendor discounts, then split
across sub-orders by `Money.allocate` over (subtotal − vendorDiscount); vendor + platform coupons ≤
`maxCouponStack`. Commission is per line, **half-even**, on line total minus its pro-rata vendor discount
(platform coupons never reduce it). `priceOrder` throws `DomainError` (`coupon.error.*`) on rejection;
`evaluateCoupon` returns `{ ok } | { ok:false, code }`. Usage counts are inputs (caller loads them, locking the
coupon row). Invariants asserted: `paid = subtotal + shipping − vendorDiscount − platformDiscount ≥ 0`,
`net = subtotal + shipping − vendorDiscount − commission`, payout postings sum to 0.

**Refunds (D12, `src/pricing/refund.ts`):** `refundAmount({subtotal, shipping, vendorDiscount, platformDiscount})` =
`paid_i` of a sub-order (≥ 0, may be 0; negative or mixed currency throws). `refundPostings(paid)` →
`[PLATFORM_ESCROW −paid, CUSTOMER +paid]` (one txn group, mirror of the escrow-IN group; sums to 0; negative throws).

**Tax withholding (G2, `src/pricing/withholding.ts`):** `withholdsTax(type)` — HOUSEHOLD / INDIVIDUAL yes,
COMPANY no. `computeTaxWithholding({taxpayerType, subtotal, vendorDiscount, net, vatBps, pitBps})` → `null` for a
COMPANY, else `{base, vat, pit, total}` with `base = subtotal − vendorDiscount` (shipping and platform coupons excluded)
and `vat` / `pit` each `applyBps(base, bps, 'half-even')` (nearest minor unit, ties to even — same mode as the
commission); throws `money.error.invalid-operand` for bps outside 0..10000, a negative base or `total > net`.
`taxWithholdingPostings(total)` → `[VENDOR_WALLET −total, TAX_PAYABLE +total]` (entry type `TAX_WITHHOLDING`, total > 0).
Rates + base rule await the owner's accountant (plan 2026-11-30 "Ngoài phạm vi").

**Withdrawals (G3, `src/pricing/withdrawal.ts`):** `withdrawalRequestPostings(a)` → `[VENDOR_WALLET −a,
PAYOUT_CLEARING +a]` (`WITHDRAWAL`), `withdrawalPaidPostings(a)` → `[PAYOUT_CLEARING −a, VENDOR_BANK +a]`
(`WITHDRAWAL_PAID`), `withdrawalReversalPostings(a)` → `[PAYOUT_CLEARING −a, VENDOR_WALLET +a]`
(`WITHDRAWAL_REVERSAL`, reject / cancel). Each sums to 0; `a` must be > 0.

**Pricing result → DB columns** (server checkout): `SubOrder.subtotalAmount` = `subtotal`, `shippingAmount` =
`shipping`, `discountAmount` = `vendorDiscount`, `platformDiscountAmount` = `platformDiscount`,
`commissionAmount` = `commission`; `Order.itemsTotal/shippingTotal/discountTotal/grandTotal` = the order totals;
`Payment.amount` = `grandTotal`; each `redemptions[]` entry → one `CouponRedemption` (`discount`).

## Orders (`src/orders`)

`deriveOrderStatus(statuses)` (D11, first match wins): all CANCELLED → CANCELLED; all AWAITING_PAYMENT →
AWAITING_PAYMENT; all REFUNDED → REFUNDED; any REFUNDED → PARTIALLY_REFUNDED; all COMPLETED ignoring
REFUNDED/CANCELLED (≥ 1 COMPLETED) → COMPLETED; otherwise PAID. Empty input throws `common.error.internal`.
Every writer of `SubOrder.status` must recompute `Order.status` with it in the same transaction.

`sub-order-state.ts` — the sub-order state machine (D11), the one table of legal moves: `SUB_ORDER_TRANSITIONS`
(from → `[{ to, actors }]`), `canTransition(from, to, actor)`, `assertTransition` (throws 409
`order.error.invalid-status-transition {from, to}`), `transitionSources(to, actor)`. Actors (`SubOrderActor`):
`CUSTOMER`, `VENDOR`, `PLATFORM` (admin refund), `SYSTEM` (webhook / jobs). Edges: AWAITING_PAYMENT → PAID
(SYSTEM) | CANCELLED (CUSTOMER, SYSTEM); PAID → PROCESSING (VENDOR); PROCESSING → SHIPPED (VENDOR); SHIPPED →
DELIVERED (VENDOR, SYSTEM — auto-deliver) | COMPLETED (CUSTOMER); DELIVERED → COMPLETED (CUSTOMER, SYSTEM); PAID →
REFUNDED (PLATFORM, VENDOR — reject, CUSTOMER — cancel, SYSTEM — SLA); PROCESSING → REFUNDED (PLATFORM, VENDOR,
SYSTEM); SHIPPED / DELIVERED → REFUNDED (PLATFORM). COMPLETED / REFUNDED / CANCELLED are terminal. Every writer of
`SubOrder.status` checks it.

`sla.ts` (plan 2026-11-30 G5): `SubOrderSlaSettings` (`vendorAcceptHours`, `vendorShipHours`, `autoDeliverDays`),
`subOrderSlaDeadline({status, paidAt, acceptedAt, shippedAt}, settings)` → `{kind, dueAt}` | null (PAID → ACCEPT =
`paidAt + vendorAcceptHours`, PROCESSING → SHIP = `acceptedAt + vendorShipHours`, SHIPPED → AUTO_DELIVER =
`max(shippedAt, acceptedAt) + autoDeliverDays` — `acceptedAt` is later only on rows already SHIPPED at the SLA migration, backfilled to the deploy time; null for other statuses or a missing timestamp), `acceptReminderLeadHours(hours)` =
min(`SLA_ACCEPT_REMINDER_LEAD_HOURS` 12, hours / 2), `acceptReminderAt`, `SLA_REFUND_REASON` (ACCEPT →
`SLA_ACCEPT_EXPIRED`, SHIP → `SLA_SHIP_EXPIRED`). Deadlines always derive from the fact timestamps + the current
settings (a changed window moves every open deadline). Used by the vendor read API and the worker.

Escrow (`src/orders/escrow.ts`, D3/D7/D12): `subOrderPaid({subtotal, shipping, vendorDiscount, platformDiscount})` =
`paid_i` (throws if negative); `subOrderNet({...same, commission})` = `net_i` = subtotal + shipping − vendorDiscount − commission (throws if negative; the payout job feeds `subOrderPaid` + `subOrderNet` into `computePayoutPostings`); `computeEscrowInPostings(paid)` → `[CUSTOMER −paid, PLATFORM_ESCROW +paid]` (payment
confirmed, entry type `ESCROW_IN`); `computeRefundPostings(paid)` → `[PLATFORM_ESCROW −paid, CUSTOMER +paid]` (refund,
`REFUND`). One ledger txn group per sub-order; skip a group when `paid_i` is 0. Shared by the API (payment confirmation)
and the worker (zero-amount confirmation, payouts).

`PROVIDER_CURRENCIES` / `providerSupportsCurrency(provider, currency)`: VNPay charges VND only, Stripe VND + USD.
Checked at checkout and payment retry (`payment.error.provider-currency-unsupported`).

## Rules specific to this package

- **No module side effects:** `package.json` declares `"sideEffects": false`, so the storefront
  (webpack) and admin (Vite) bundles skip every module of this package whose exports they do not use
  (T10.3: −3 to −12 kB First Load JS per storefront page, admin entry chunk 839 → 813 kB). Module scope
  may only define things: no zod global registry (`.meta()`, `z.globalRegistry.add`), `z.config()`,
  prototype patches or other code that must run just because a file was imported. The server and the
  workers do not bundle this package, so the flag changes nothing there.
- **Money:** integer minor units only. Arithmetic ops (`of`, `add`, `subtract`, `sum`, `multiply`,
  `applyBps`, `allocate`, `divide`) validate safe integers and compute in BigInt; overflow throws
  `money.error.overflow`. `applyBps` and `divide` (by a positive integer, e.g. an average) have no default rounding — pick `floor` / `ceil` / `half-up` /
  `half-even` explicitly. `allocate` (largest-remainder) always sums back to the input.
- **Money ↔ DB:** the API shape is nested `{ amount, currency }`; DB columns are flat `xxxAmount` +
  `xxxCurrency` (or a row-level `currency`). The server's repository layer maps between them.
  DB columns are `BigInt`; convert with `toMoney` / `toDbAmount` from `@repo/db`.
- **Enums:** values must equal `packages/db/prisma/schema.prisma` exactly. `test/enums.test.ts` parses the
  schema file and fails if an enum is added, removed or changed on either side — update both together.
- **IDs:** canonical uppercase ULID (`ulid` package output). Non-ULID ids fail validation (the db seed uses
  fixed canonical ULIDs for this reason).
- **Errors:** codes are i18n keys, `<domain>.error.<kebab>`. New code → add to `ERROR_CODES` and
  `ERROR_HTTP_STATUS` (the compiler enforces the second). No user-facing text in this package.
- **Calendar:** dates are plain `CalendarDate` `{ year, month, day }` in Vietnam time — take "today" with
  `vietnamToday(new Date())`, never the device timezone. Lunar dates use Hồ Ngọc Đức's algorithm at UTC+7
  (differs from the Chinese UTC+8 calendar in some years); `test/calendar.test.ts` pins known Tết / Mid-Autumn
  dates. New event → add its id to `SEASONAL_EVENT_IDS` + a `SEASONAL_EVENTS` entry, then `events.<id>` copy in
  `@repo/i18n` (a test enforces it) and a visual in each app. Overlaps resolve by `priority`, then nearest day.
- **Pagination:** list endpoints use `PageQuerySchema` (`cursor?: ULID`, `limit` 1..100 default 20, coerced
  from query strings) and return `PageSchema(item)` = `{ items, nextCursor: ULID | null }` (`schemas/common.ts`).
- **Schemas:** read shapes mirror DB nullability (`null`, not optional). Request schemas never carry
  `price`, `vendorId`, `userId` or `role` — the server re-reads them.
- **CRM templates:** plain text only. Placeholders are `{customerName}`, `{shopName}`, `{couponCode}` and
  nothing else; links are rejected (`crm.error.links-not-allowed`); `{couponCode}` requires an attached coupon.
- **Live (`schemas/live.ts`):** request/read shapes, the realtime `LiveEventSchema` union (SSE
  payloads) and `LiveOutboxEventSchema` (outbox rows the worker consumes) — the shared contract of
  `docs/superpowers/plans/2026-11-23-live-shopping.md` §1. `ReactionKind` lives here, not in
  `enums/`, because it is never persisted. Storefront reads: `PublicLiveSession` (+ `vendor: LiveSessionVendor`)
  and `PublicLiveSessionDetail` (+ `productSummaries: ProductSummary[]`). Request datetimes accept an offset; read datetimes are UTC `Z`.

## Commands

- `pnpm --filter @repo/core typecheck` — `tsc` for `src/` and `test/` (tests have their own `test/tsconfig.json` with Node types)
- `pnpm --filter @repo/core test` — Vitest, no services needed
- `pnpm --filter @repo/core build` — tsup → `dist/` (ESM + CJS + d.ts)
- `pnpm --filter @repo/core lint` — ESLint (shared type-checked `@repo/config/eslint`), 0 warnings; `tsconfig.json` extends `../config/...` by relative path so the project service can resolve `test/tsconfig.json` (typescript-eslint does not realpath the `@repo/config` symlink)
