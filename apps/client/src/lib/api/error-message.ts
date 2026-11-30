import type { ErrorParams } from '@repo/core';
import { createTranslator, formatDateTime, translateError, type AppLocale } from '@repo/i18n';
import type { CartLineView } from '../cart';
import type { AddToCartResult } from '../guest-cart';
import { ApiError } from './errors';

/** The `errorCode` of an `ApiError`, or null for anything else (network failure, parse error). */
export function errorCodeOfThrown(error: unknown): string | null {
  return error instanceof ApiError ? error.errorCode : null;
}

/**
 * Params as shown to the user: an ISO instant the API sends as `retryAt` (e.g.
 * `checkout.error.too-many-recent-unpaid-orders`) is rendered with the i18n date-time formatter —
 * the storefront's usual `Asia/Ho_Chi_Minh` zone, named ("GMT+7") so a viewer abroad reads it
 * right; anything else (or an unparsable value) is passed through unchanged.
 */
export function displayParams(
  locale: AppLocale,
  params: ErrorParams | undefined,
): ErrorParams | undefined {
  const retryAt = params?.retryAt;
  if (!params || typeof retryAt !== 'string' || Number.isNaN(Date.parse(retryAt))) return params;
  return { ...params, retryAt: formatDateTime(retryAt, locale, { withZone: true }) };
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

/** Why an add-to-cart did nothing, for the product page / card. `limit` = the product's limit. */
export function describeAddRefusal(
  locale: AppLocale,
  result: Exclude<AddToCartResult, 'added'>,
  limit: number | null,
): string {
  if (result === 'currency-mismatch')
    return translateError(locale, 'checkout.error.currency-mismatch');
  const t = createTranslator(locale);
  return result === 'limit-reached' && limit !== null
    ? t('product.limitReached', { count: limit })
    : t('product.outOfStock');
}

/**
 * Text of the API error that sent the customer back to a checkout step. A purchase-limit refusal
 * names the product (resolved from the cart line with the reported `productId`) and is phrased by
 * what the customer's other orders already hold; anything else is the translated error.
 */
export function checkoutNoticeText(
  locale: AppLocale,
  notice: { errorCode: string; params?: ErrorParams },
  lines: readonly Pick<CartLineView, 'productId' | 'productName'>[],
): string {
  const { productId, limit, alreadyOrdered } = notice.params ?? {};
  const line = lines.find((l) => l.productId === productId);
  if (
    notice.errorCode === 'checkout.error.purchase-limit-exceeded' &&
    line &&
    typeof limit === 'number' &&
    typeof alreadyOrdered === 'number'
  ) {
    const t = createTranslator(locale);
    const product = line.productName;
    const remaining = limit - alreadyOrdered;
    if (alreadyOrdered === 0) return t('checkout.purchaseLimit.lower', { product, limit });
    if (remaining < 1) return t('checkout.purchaseLimit.reached', { product, limit });
    return t('checkout.purchaseLimit.remaining', {
      product,
      limit,
      ordered: alreadyOrdered,
      remaining,
    });
  }
  return translateError(locale, notice.errorCode, displayParams(locale, notice.params));
}
