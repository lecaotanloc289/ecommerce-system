import type { CheckoutStepName } from './checkout';

/**
 * Where to send the customer after the API rejected "place order" (or a payment retry) with
 * `errorCode`: the step where they can fix it, or null to stay where they are (the message is
 * enough, or nothing on the page can fix it).
 */
export function stepForError(errorCode: string | null): CheckoutStepName | null {
  if (!errorCode) return null;
  switch (errorCode) {
    case 'checkout.error.empty-cart':
    case 'checkout.error.out-of-stock':
    case 'checkout.error.price-changed':
    case 'checkout.error.currency-mismatch':
    case 'checkout.error.purchase-limit-exceeded':
    case 'product.error.not-available':
    case 'product.error.variant-not-found':
    case 'cart.error.quantity-exceeds-stock':
    case 'cart.error.purchase-limit-exceeded':
      return 'cart';
    case 'checkout.error.address-not-found':
      return 'info';
    case 'checkout.error.shipping-method-invalid':
    case 'checkout.error.shipping-method-missing':
    case 'payment.error.provider-currency-unsupported':
      // The provider is picked together with shipping.
      return 'shipping';
    // Decision G7: the review step asks to accept the current terms.
    case 'terms.error.not-accepted':
    case 'terms.error.version-mismatch':
      return 'review';
    default:
      // Coupon errors (`coupon.error.*`) are fixed on the review step itself. The unpaid-order caps
      // (`too-many-unpaid-orders`, `too-many-recent-unpaid-orders`) stay there too: no step fixes them.
      return errorCode.startsWith('coupon.error.') ? 'review' : null;
  }
}

/** The step's route (locale-less). */
export const STEP_PATH: Record<CheckoutStepName, string> = {
  cart: '/cart',
  info: '/checkout/info',
  shipping: '/checkout/shipping',
  review: '/checkout/review',
};
