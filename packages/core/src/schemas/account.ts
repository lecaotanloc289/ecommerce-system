import { z } from 'zod';
import {
  ApplicationStatusSchema,
  ConsentActionSchema,
  ConsentSourceSchema,
  LocaleSchema,
  OAuthProviderSchema,
  RoleSchema,
  UserStatusSchema,
} from '../enums';
import {
  CouponIdSchema,
  OrderIdSchema,
  ProductIdSchema,
  ProductVariantIdSchema,
  ReviewIdSchema,
  SubOrderIdSchema,
  UserIdSchema,
  VendorApplicationIdSchema,
  VendorIdSchema,
} from '../ids';
import { AddressSchema } from './address';
import { IsoDateTimeSchema } from './datetime';
import { NonNegativeMoneySchema } from './money';
import { NotificationSchema } from './notification';
import { OrderSchema } from './order';

// Accounts & legal (decision G7): terms acceptance, account deletion, personal-data export.

/**
 * Version of the storefront terms of service + privacy policy the user accepts (decision G7).
 * Bump it whenever the legal text changes materially: every signed-in customer is asked again and
 * checkout is refused (`terms.error.not-accepted`) until they accept the new version.
 */
export const TERMS_VERSION = '2026-11-30';

/** Version of the seller agreement an applicant accepts with a vendor application. */
export const SELLER_AGREEMENT_VERSION = '2026-11-30';

const VersionSchema = z.string().trim().min(1).max(32);

/**
 * Body of `POST /v1/me/accept-terms`: the version the user was shown. A version other than the
 * current `TERMS_VERSION` (a stale tab) is refused with 409 `terms.error.version-mismatch`.
 */
export const AcceptTermsSchema = z.object({ version: VersionSchema });
export type AcceptTerms = z.infer<typeof AcceptTermsSchema>;

/** Seller agreement version field of `VendorApplicationCreate` (checked like `AcceptTerms`). */
export const SellerAgreementVersionSchema = VersionSchema;

/** Body of `POST /v1/me/delete`: an explicit confirmation, so a stray request deletes nothing. */
export const AccountDeleteSchema = z.object({ confirm: z.literal(true) });
export type AccountDelete = z.infer<typeof AccountDeleteSchema>;

// ---------------------------------------------------------------- export

/**
 * `GET /v1/me/export`: everything the platform holds about the caller as a person, as JSON
 * (decision G7). Only the caller's own rows; other people appear as ids or public shop names only.
 * KYC numbers of vendor applications are masked (the full values never leave staff screens).
 */
export const AccountExportSchema = z.object({
  exportedAt: IsoDateTimeSchema,
  profile: z.object({
    id: UserIdSchema,
    email: z.string().nullable(),
    name: z.string(),
    avatarUrl: z.string().nullable(),
    primaryLocale: LocaleSchema,
    status: UserStatusSchema,
    termsVersion: z.string().nullable(),
    termsAcceptedAt: IsoDateTimeSchema.nullable(),
    createdAt: IsoDateTimeSchema,
  }),
  oauthIdentities: z.array(
    z.object({
      provider: OAuthProviderSchema,
      emailVerified: z.boolean(),
      createdAt: IsoDateTimeSchema,
    }),
  ),
  roles: z.array(z.object({ role: RoleSchema, vendorId: VendorIdSchema.nullable() })),
  addresses: z.array(AddressSchema),
  cartItems: z.array(
    z.object({
      variantId: ProductVariantIdSchema,
      quantity: z.number().int().positive(),
      addedAt: IsoDateTimeSchema,
    }),
  ),
  orders: z.array(OrderSchema),
  couponRedemptions: z.array(
    z.object({
      couponId: CouponIdSchema,
      orderId: OrderIdSchema.nullable(),
      discount: NonNegativeMoneySchema,
      redeemedAt: IsoDateTimeSchema,
    }),
  ),
  reviews: z.array(
    z.object({
      id: ReviewIdSchema,
      productId: ProductIdSchema,
      subOrderId: SubOrderIdSchema,
      rating: z.number().int().min(1).max(5),
      body: z.string().nullable(),
      createdAt: IsoDateTimeSchema,
    }),
  ),
  notifications: z.array(NotificationSchema),
  vendorPreferences: z.array(
    z.object({
      vendorId: VendorIdSchema,
      marketingOptInAt: IsoDateTimeSchema.nullable(),
      marketingOptOutAt: IsoDateTimeSchema.nullable(),
      serviceOptOutAt: IsoDateTimeSchema.nullable(),
    }),
  ),
  consentEvents: z.array(
    z.object({
      vendorId: VendorIdSchema,
      action: ConsentActionSchema,
      source: ConsentSourceSchema,
      createdAt: IsoDateTimeSchema,
    }),
  ),
  vendorApplications: z.array(
    z.object({
      id: VendorApplicationIdSchema,
      status: ApplicationStatusSchema,
      displayName: z.string().nullable(),
      slug: z.string().nullable(),
      taxIdMasked: z.string(),
      nationalIdNumberMasked: z.string(),
      bankName: z.string(),
      bankAccountNumberMasked: z.string(),
      accountHolder: z.string(),
      sellerAgreementVersion: z.string().nullable(),
      rejectReason: z.string().nullable(),
      reviewedAt: IsoDateTimeSchema.nullable(),
      createdAt: IsoDateTimeSchema,
    }),
  ),
});
export type AccountExport = z.infer<typeof AccountExportSchema>;
