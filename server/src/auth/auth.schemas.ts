// Server-internal auth schemas (token claims, request user, OAuth profile). The HTTP response shapes
// (TokenResponse, MeResponse) live in @repo/core/schemas/me so @repo/sdk and the frontends share them.
import { z } from 'zod';
import {
  MfaSessionStateSchema,
  OAuthProviderSchema,
  RoleSchema,
  UlidSchema,
  UserIdSchema,
  VendorIdSchema,
} from '@repo/core';

/**
 * Admin second factor state carried by an `admin`-session access token (decision G9):
 * `enroll` = no factor yet but `ADMIN_MFA_REQUIRED` and a platform role — the session must enrol,
 * `pending` = the user has an enabled TOTP factor but this session did not pass it yet,
 * `verified` = it did. Absent = nothing required (and every storefront token). The admin app reads
 * it (unverified, UX only) to decide whether to show the 2FA screen; the API enforces the policy
 * in RolesGuard from the claim + its own env.
 */
export const MfaClaimSchema = MfaSessionStateSchema;
export type MfaClaim = z.infer<typeof MfaClaimSchema>;

/**
 * Access JWT payload (Golden Rule #5). `vendorId` only for users with an ACTIVE vendor role.
 * `sid` = the session (refresh-token family) that minted it — absent on tokens not minted from a
 * session (tests) and on tokens issued before the claim existed.
 */
export const AccessTokenClaimsSchema = z.object({
  sub: UserIdSchema,
  roles: z.array(RoleSchema),
  vendorId: VendorIdSchema.optional(),
  sid: UlidSchema.optional(),
  mfa: MfaClaimSchema.optional(),
});
export type AccessTokenClaims = z.infer<typeof AccessTokenClaimsSchema>;
/** Unbranded shape (plain-string ids) — what is built from DB rows before parsing. */
export type AccessTokenClaimsInput = z.input<typeof AccessTokenClaimsSchema>;

/** Which frontend started the OAuth flow; decides the post-login redirect and the session scope. */
export const AuthAppSchema = z.enum(['web', 'admin']);
export type AuthApp = z.infer<typeof AuthAppSchema>;

/**
 * Refresh JWT payload: `fid` = token family (one per login session), `jti` = this token, `app` =
 * the app the session was started on (scopes the access tokens it mints, see `scopeClaimsToApp`).
 * Tokens issued before `app` existed have none and are treated as `web`.
 */
export const RefreshTokenClaimsSchema = z.object({
  sub: UserIdSchema,
  fid: UlidSchema,
  jti: UlidSchema,
  app: AuthAppSchema.optional(),
});
export type RefreshTokenClaims = z.infer<typeof RefreshTokenClaimsSchema>;
export type RefreshTokenClaimsInput = z.input<typeof RefreshTokenClaimsSchema>;

/** What guards attach to `request.user` and `@CurrentUser()` returns. */
export const AuthUserSchema = z.object({
  id: UserIdSchema,
  roles: z.array(RoleSchema),
  vendorId: VendorIdSchema.optional(),
  /** The token's `sid` claim: the caller's session (refresh-token family). */
  sessionId: UlidSchema.optional(),
  /** The token's `mfa` claim (G9). */
  mfa: MfaClaimSchema.optional(),
});
export type AuthUser = z.infer<typeof AuthUserSchema>;

/** Provider profile normalized by the Passport strategies. */
export const OAuthProfileSchema = z.object({
  provider: OAuthProviderSchema,
  providerUserId: z.string().min(1),
  email: z.email().nullable(),
  /** True only when the provider asserts the email is verified. */
  emailVerified: z.boolean(),
  name: z.string(),
  avatarUrl: z.url().nullable(),
});
export type OAuthProfile = z.infer<typeof OAuthProfileSchema>;
