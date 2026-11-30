import { z } from 'zod';
import { TokenResponseSchema } from './me';

/**
 * Admin two-factor authentication (decision G9): TOTP (RFC 6238, 6 digits, 30 s step) on top of
 * the OAuth login, plus one-time recovery codes. Security constants, not business tunables.
 */
export const MFA_TOTP_DIGITS = 6;
/** Recovery codes issued at enrolment (and on every regeneration, which voids the old set). */
export const MFA_RECOVERY_CODE_COUNT = 10;
/** Wrong codes in a row (per user, any MFA endpoint) before the temporary lock. */
export const MFA_MAX_FAILED_ATTEMPTS = 5;
/** How long the lock lasts; the failure counter also expires this long after the first miss. */
export const MFA_LOCKOUT_SECONDS = 15 * 60;
/** Issuer shown by authenticator apps (`otpauth://totp/<issuer>:<label>`). */
export const MFA_TOTP_ISSUER = 'Elma Marketplace';

/** Recovery-code alphabet: uppercase letters + digits without the look-alikes 0 O 1 I L. */
export const MFA_RECOVERY_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const RECOVERY_CODE_REGEX = /^[A-HJKMNP-Z2-9]{10}$/;
const TOTP_REGEX = /^\d{6}$/;

/**
 * Canonical form of a typed recovery code: uppercase, spaces and hyphens removed
 * (`abcde-fghjk` → `ABCDEFGHJK`). Codes are shown as `XXXXX-XXXXX`.
 */
export function normalizeRecoveryCode(input: string): string {
  return input.replace(/[\s-]/g, '').toUpperCase();
}

export function isTotpCode(input: string): boolean {
  return TOTP_REGEX.test(input.trim());
}

export function isRecoveryCode(input: string): boolean {
  return RECOVERY_CODE_REGEX.test(normalizeRecoveryCode(input));
}

/**
 * The `mfa` claim of an admin-session access token: `enroll` (a factor is required but none is set
 * up), `pending` (factor enabled, this session has not passed it), `verified`. Absent = nothing
 * required. The admin app reads it (without verifying the token — UX only) to show the 2FA screen.
 */
export const MfaSessionStateSchema = z.enum(['enroll', 'pending', 'verified']);
export type MfaSessionState = z.infer<typeof MfaSessionStateSchema>;

/** A 6-digit code from the authenticator app. */
export const TotpCodeSchema = z.string().trim().regex(TOTP_REGEX, { message: 'Expected 6 digits' });
export type TotpCode = z.infer<typeof TotpCodeSchema>;

/** Body carrying a TOTP code only (enrolment confirmation). */
export const MfaTotpBodySchema = z.object({ code: TotpCodeSchema });
export type MfaTotpBody = z.infer<typeof MfaTotpBodySchema>;

/**
 * Body of a second-factor challenge: a 6-digit TOTP code **or** a recovery code (the server tells
 * them apart by shape). Used to verify a session, to disable the factor and to regenerate codes.
 */
export const MfaChallengeSchema = z.object({
  code: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .refine((code) => isTotpCode(code) || isRecoveryCode(code), {
      message: 'Expected a 6-digit code or a recovery code',
    }),
});
export type MfaChallenge = z.infer<typeof MfaChallengeSchema>;

/** `GET /v1/auth/mfa`: the caller's factor and what this session still has to do. */
export const MfaStatusSchema = z.object({
  /** A confirmed TOTP factor exists. */
  enabled: z.boolean(),
  /** This session (refresh-token family) passed the second factor. */
  verified: z.boolean(),
  /** The admin portals refuse this session until it is verified (enrolled user, or platform role + `ADMIN_MFA_REQUIRED`). */
  required: z.boolean(),
  /** Unused recovery codes left. */
  recoveryCodesRemaining: z.number().int().nonnegative(),
});
export type MfaStatus = z.infer<typeof MfaStatusSchema>;

/** `POST /v1/auth/mfa/enrollment`: a new pending secret (shown once; QR built from `otpauthUri`). */
export const MfaEnrollmentSchema = z.object({
  /** Base32 secret for manual entry. */
  secret: z.string().min(16),
  otpauthUri: z.string().startsWith('otpauth://totp/'),
});
export type MfaEnrollment = z.infer<typeof MfaEnrollmentSchema>;

/** Freshly issued recovery codes (`XXXXX-XXXXX`), shown once — the server keeps only hashes. */
export const MfaRecoveryCodesSchema = z.object({
  recoveryCodes: z.array(z.string()).length(MFA_RECOVERY_CODE_COUNT),
});
export type MfaRecoveryCodes = z.infer<typeof MfaRecoveryCodesSchema>;

/** Enrolment confirmed: an access token for this (now verified) session + the recovery codes. */
export const MfaEnrollmentResultSchema = MfaRecoveryCodesSchema.extend({
  token: TokenResponseSchema,
});
export type MfaEnrollmentResult = z.infer<typeof MfaEnrollmentResultSchema>;

/** Body of `POST /v1/platform/users/:id/mfa/reset` (another admin, lost device). */
export const MfaResetSchema = z.object({ reason: z.string().trim().min(3).max(500) });
export type MfaReset = z.infer<typeof MfaResetSchema>;

export const MfaResetResultSchema = z.object({
  /** Sessions of the user that were signed out. */
  revokedSessions: z.number().int().nonnegative(),
});
export type MfaResetResult = z.infer<typeof MfaResetResultSchema>;
