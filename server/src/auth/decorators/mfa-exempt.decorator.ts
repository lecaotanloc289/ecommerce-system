import { SetMetadata } from '@nestjs/common';

export const MFA_EXEMPT_KEY = 'auth:mfa-exempt';

/**
 * Opts a handler / controller out of the second-factor policy of RolesGuard (decision G9). Only
 * for the routes a session needs in order to pass the factor: `GET /auth/me` and `/auth/mfa/*`
 * (`/auth/refresh` and `/auth/logout` take no access token, so RolesGuard never runs there).
 */
export const MfaExempt = () => SetMetadata(MFA_EXEMPT_KEY, true);
