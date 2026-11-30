/**
 * Cookie consent (decision G8): the visitor's choice lives in a first-party cookie, so it is the
 * same on every page and survives storage clean-ups that keep cookies. The storefront sets no
 * optional (analytics / marketing) cookie today; anything that would must first check
 * `hasOptionalCookieConsent()`.
 */
export const COOKIE_CONSENT_NAME = 'cookie_consent';

/** About six months — after that the banner asks again. */
export const COOKIE_CONSENT_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;

export type CookieConsent = 'all' | 'essential';

/** The stored choice in a `document.cookie` string, or null when there is none / it is unknown. */
export function readCookieConsent(cookieHeader: string): CookieConsent | null {
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== COOKIE_CONSENT_NAME) continue;
    const value = part.slice(separator + 1).trim();
    return value === 'all' || value === 'essential' ? value : null;
  }
  return null;
}

/** The `document.cookie` assignment that stores `choice` (site-wide, Lax, Secure on https). */
export function cookieConsentAssignment(choice: CookieConsent, secure: boolean): string {
  return [
    `${COOKIE_CONSENT_NAME}=${choice}`,
    'Path=/',
    `Max-Age=${COOKIE_CONSENT_MAX_AGE_SECONDS}`,
    'SameSite=Lax',
    ...(secure ? ['Secure'] : []),
  ].join('; ');
}

/** True only after the visitor chose "Accept all" (browser only; false during SSR). */
export function hasOptionalCookieConsent(): boolean {
  return typeof document !== 'undefined' && readCookieConsent(document.cookie) === 'all';
}
