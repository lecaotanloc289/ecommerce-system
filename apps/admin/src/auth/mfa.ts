import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  isRecoveryCode,
  isTotpCode,
  MfaSessionStateSchema,
  MfaStatusSchema,
  type MfaSessionState,
  type MfaStatus,
  type TokenResponse,
} from '@repo/core';
import { ApiError, unwrap } from '@/lib/api-error';
import { api, authStore } from './session';

/** Query key of `GET /v1/auth/mfa` (the caller's 2FA state for this session). */
export const MFA_STATUS_KEY = ['auth', 'mfa'] as const;

export function useMfaStatus(enabled = true) {
  return useQuery({
    queryKey: MFA_STATUS_KEY,
    enabled,
    queryFn: async (): Promise<MfaStatus> =>
      MfaStatusSchema.parse(await unwrap(api.GET('/v1/auth/mfa'))),
  });
}

/**
 * After the API verified a code it returns an access token carrying `mfa: verified` for this
 * session: keep it (memory only) and re-read the 2FA state so the gate opens.
 */
export function useApplyVerifiedToken(): (token: TokenResponse) => Promise<void> {
  const queryClient = useQueryClient();
  return async (token) => {
    authStore.setState({ accessToken: token.accessToken });
    await queryClient.invalidateQueries({ queryKey: MFA_STATUS_KEY });
  };
}

/** A typed code the API can check: 6 digits or a recovery code (`ABCDE-FGHJK`). */
export function isChallengeCode(value: string): boolean {
  return isTotpCode(value) || isRecoveryCode(value);
}

/**
 * The `mfa` claim of the in-memory access token (decision G9), read **without** verifying the
 * signature — UX only: it decides whether to show the 2FA screen; the API enforces the policy.
 * Null when absent or the token is not a readable JWT.
 */
export function accessTokenMfaState(accessToken: string | null): MfaSessionState | null {
  const payload = accessToken?.split('.')[1];
  if (!payload) return null;
  try {
    const claims: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof claims !== 'object' || claims === null || !('mfa' in claims)) return null;
    return MfaSessionStateSchema.safeParse(claims.mfa).data ?? null;
  } catch {
    return null;
  }
}

/** The token a `mfa-required` answer last triggered a refresh for (one refresh per token). */
let refreshedForToken: string | null = null;

/**
 * Query / mutation cache error hook: the API refused this session with 403
 * `auth.error.mfa-required` although its token did not show the 2FA screen — a token minted before
 * the policy applied, or one still `verified` after the factor was turned off elsewhere. A fresh
 * token carries the current claim, so restore the session once for that token; `RequireMfa` then
 * shows the right screen. A 403 does not trigger the SDK's own 401 refresh.
 */
export function handleMfaRequiredError(error: unknown): void {
  if (!(error instanceof ApiError) || error.errorCode !== 'auth.error.mfa-required') return;
  const { accessToken, restoreSession } = authStore.getState();
  if (accessToken === null || accessToken === refreshedForToken) return;
  refreshedForToken = accessToken;
  void restoreSession();
}
