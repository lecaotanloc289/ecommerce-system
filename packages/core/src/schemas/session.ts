import { z } from 'zod';
import { SessionIdSchema } from '../ids';
import { IsoDateTimeSchema } from './datetime';

/** Which frontend a login session belongs to (`?app=` of the OAuth start). */
export const SessionAppSchema = z.enum(['web', 'admin']);
export type SessionApp = z.infer<typeof SessionAppSchema>;

/**
 * One login session of the caller (`GET /v1/me/sessions`) = one refresh-token family. Sessions
 * started before the metadata existed have `app` / `createdAt` / `ip` / `userAgent` null.
 */
export const UserSessionSchema = z.object({
  id: SessionIdSchema,
  app: SessionAppSchema.nullable(),
  createdAt: IsoDateTimeSchema.nullable(),
  /** Last token refresh (≈ last activity, at most one access-token lifetime stale). */
  lastUsedAt: IsoDateTimeSchema.nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  /** Passed the admin second factor (G9). */
  mfaVerified: z.boolean(),
  /** The session making this request. */
  current: z.boolean(),
});
export type UserSession = z.infer<typeof UserSessionSchema>;

/** Newest activity first. */
export const UserSessionListSchema = z.object({ items: z.array(UserSessionSchema) });
export type UserSessionList = z.infer<typeof UserSessionListSchema>;

export const UserSessionParamsSchema = z.object({ id: SessionIdSchema });
export type UserSessionParams = z.infer<typeof UserSessionParamsSchema>;

/** `POST /v1/me/sessions/revoke-all`: how many other sessions were signed out. */
export const RevokeSessionsResultSchema = z.object({ revoked: z.number().int().nonnegative() });
export type RevokeSessionsResult = z.infer<typeof RevokeSessionsResultSchema>;
