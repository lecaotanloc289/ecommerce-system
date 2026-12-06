import type { AuditEntry } from '../audit/audit.service';
import type { AuthApp, AuthUser, OAuthProfile } from '../auth/auth.schemas';
import type { RateLimitTier } from '../common/rate-limit';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by JwtAuthGuard after verifying the access token. */
    user?: AuthUser;
    /** Set by the OAuth callback guards (Passport `property: 'oauthProfile'`). */
    oauthProfile?: OAuthProfile;
    /** Set by the OAuth callback guards once `?state` matched that app's state cookie. */
    oauthApp?: AuthApp;
    /** Exact body bytes, only on routes with `rawBody: true` config (`@SignedWebhookRoute()`). */
    rawBody?: Buffer;
    /** Set by AuditInterceptor for `@AuditAction(…, { inTransaction: true })` handlers. */
    auditEntry?: AuditEntry;
  }

  interface FastifyContextConfig {
    /** Set by `@RateLimit(tier)`; read by the rate-limit `max` resolver. */
    rateLimitTier?: RateLimitTier;
    /** Set by `@SignedWebhookRoute()`; read by the `registerRawBodyCapture` preParsing hook. */
    rawBody?: boolean;
  }
}
