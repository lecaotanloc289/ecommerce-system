import { TERMS_VERSION, type MeResponse } from '@repo/core';
import { LEGAL_PAGES } from './legal';

/**
 * True when the signed-in user has not accepted the current terms (decision G7): never accepted,
 * or an older `TERMS_VERSION`. The API refuses checkout until they do (`terms.error.not-accepted`).
 */
export function needsTermsAcceptance(
  user: Pick<MeResponse, 'termsAcceptedVersion'> | null,
): boolean {
  return user !== null && user.termsAcceptedVersion !== TERMS_VERSION;
}

const LEGAL_PATHS: ReadonlySet<string> = new Set(Object.values(LEGAL_PAGES));

/** The prompt stays out of the way on the legal pages themselves (the user is reading them). */
export function isLegalPath(pathname: string): boolean {
  return LEGAL_PATHS.has(pathname);
}
