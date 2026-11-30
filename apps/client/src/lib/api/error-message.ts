import type { ErrorParams } from '@repo/core';
import { formatDateTime, translateError, type AppLocale } from '@repo/i18n';
import { ApiError } from './errors';

/** The `errorCode` of an `ApiError`, or null for anything else (network failure, parse error). */
export function errorCodeOfThrown(error: unknown): string | null {
  return error instanceof ApiError ? error.errorCode : null;
}

/**
 * Params as shown to the user: an ISO instant the API sends as `retryAt` (e.g.
 * `checkout.error.too-many-recent-unpaid-orders`) is rendered with the i18n date-time formatter;
 * anything else (or an unparsable value) is passed through unchanged.
 */
export function displayParams(
  locale: AppLocale,
  params: ErrorParams | undefined,
): ErrorParams | undefined {
  const retryAt = params?.retryAt;
  if (!params || typeof retryAt !== 'string' || Number.isNaN(Date.parse(retryAt))) return params;
  return { ...params, retryAt: formatDateTime(retryAt, locale) };
}

/** User-facing text for a failed call: the API's `errorCode` translated, else the generic message. */
export function describeError(locale: AppLocale, error: unknown): string {
  const params = error instanceof ApiError ? error.params : undefined;
  return translateError(
    locale,
    errorCodeOfThrown(error) ?? 'common.error.internal',
    displayParams(locale, params),
  );
}
