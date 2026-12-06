import type { SubOrderRefundReason } from '@repo/core';
import type { WebMessageKey } from './translator';

/** Catalog key of each fixed refund reason (plan 2026-11-30 G5), for storefront, admin and emails (web catalog: both translators serve it). */
export const REFUND_REASON_KEYS: Readonly<Record<SubOrderRefundReason, WebMessageKey>> = {
  VENDOR_OUT_OF_STOCK: 'orderLifecycle.reason.vendorOutOfStock',
  VENDOR_CANNOT_SHIP: 'orderLifecycle.reason.vendorCannotShip',
  VENDOR_PRICING_ERROR: 'orderLifecycle.reason.vendorPricingError',
  VENDOR_OTHER: 'orderLifecycle.reason.vendorOther',
  CUSTOMER_CHANGED_MIND: 'orderLifecycle.reason.customerChangedMind',
  CUSTOMER_ORDERED_BY_MISTAKE: 'orderLifecycle.reason.customerOrderedByMistake',
  CUSTOMER_FOUND_BETTER_PRICE: 'orderLifecycle.reason.customerFoundBetterPrice',
  CUSTOMER_OTHER: 'orderLifecycle.reason.customerOther',
  SLA_ACCEPT_EXPIRED: 'orderLifecycle.reason.slaAcceptExpired',
  SLA_SHIP_EXPIRED: 'orderLifecycle.reason.slaShipExpired',
};
