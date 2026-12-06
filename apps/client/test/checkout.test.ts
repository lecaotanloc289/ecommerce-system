import { describe, expect, it } from 'vitest';
import { CartShippingOptionsSchema, PricePreviewSchema } from '@repo/core';
import { formatDateTime } from '@repo/i18n';
import {
  checkoutNoticeText,
  describeAddRefusal,
  describeError,
  displayParams,
} from '../src/lib/api/error-message';
import { ApiError } from '../src/lib/api/errors';
import { CartItemSnapshotSchema, type CartLineView } from '../src/lib/cart';
import {
  EMPTY_CHOICES,
  buildCheckoutBody,
  checkoutFingerprint,
  checkoutGuard,
  methodsForVendor,
  pricePreviewBody,
  pricePreviewKey,
  previewTotals,
  resolveProvider,
  resolveShipping,
  sanitizeChoices,
  supportedProviders,
  type CheckoutChoices,
  type GuardInput,
} from '../src/lib/checkout';
import { stepForError } from '../src/lib/checkout-errors';

const ulid = (n: number) => `01JD${String(n).padStart(22, '0')}`;
const V1 = ulid(100);
const V2 = ulid(200);

function line(n: number, vendorId: string, overrides: Partial<CartLineView> = {}): CartLineView {
  const snapshot = CartItemSnapshotSchema.parse({
    variantId: ulid(n),
    productId: ulid(n + 1000),
    vendorId,
    productName: `Product ${n}`,
    productSlug: `product-${n}`,
    attributes: {},
    imageUrl: null,
    unitPrice: { amount: 100_000, currency: 'VND' },
    stockAvailable: 5,
    vendorName: `Vendor ${vendorId.slice(-3)}`,
    vendorSlug: `vendor-${vendorId.slice(-3)}`,
  });
  return { ...snapshot, quantity: 1, unavailable: false, maxQty: 5, ...overrides };
}

const options = CartShippingOptionsSchema.parse({
  groups: [
    {
      vendorId: V1,
      methods: [
        {
          id: ulid(11),
          vendorId: V1,
          name: 'Express',
          price: { amount: 60_000, currency: 'VND' },
          estDays: 1,
          isActive: true,
        },
        {
          id: ulid(12),
          vendorId: V1,
          name: 'Standard',
          price: { amount: 25_000, currency: 'VND' },
          estDays: 4,
          isActive: true,
        },
        {
          id: ulid(13),
          vendorId: V1,
          name: 'Off',
          price: { amount: 0, currency: 'VND' },
          estDays: 2,
          isActive: false,
        },
      ],
    },
    {
      vendorId: V2,
      methods: [
        {
          id: ulid(21),
          vendorId: V2,
          name: 'Only',
          price: { amount: 30_000, currency: 'VND' },
          estDays: 3,
          isActive: true,
        },
      ],
    },
  ],
});

const twoVendorLines = [line(1, V1), line(2, V2)];

const complete: CheckoutChoices = {
  addressId: ulid(900),
  shipping: { [V1]: ulid(12), [V2]: ulid(21) },
  provider: 'VNPAY',
  couponCodes: [],
  zaloOptIn: false,
};

const base = (over: Partial<GuardInput> = {}): GuardInput => ({
  authenticated: true,
  lines: twoVendorLines,
  hasMixedCurrency: false,
  choices: complete,
  shippingOptions: options,
  ...over,
});

describe('checkoutGuard', () => {
  it('sends guests to sign-in, whatever the step', () => {
    for (const step of ['info', 'shipping', 'review'] as const) {
      expect(checkoutGuard(step, base({ authenticated: false }))).toBe('sign-in');
    }
  });

  it('sends an empty, all-unavailable or mixed-currency cart back to the cart', () => {
    expect(checkoutGuard('info', base({ lines: [] }))).toBe('cart');
    expect(checkoutGuard('info', base({ lines: [line(1, V1, { unavailable: true })] }))).toBe(
      'cart',
    );
    expect(checkoutGuard('shipping', base({ hasMixedCurrency: true }))).toBe('cart');
  });

  it('needs an address before shipping and review', () => {
    const noAddress = { ...complete, addressId: null };
    expect(checkoutGuard('info', base({ choices: noAddress }))).toBeNull();
    expect(checkoutGuard('shipping', base({ choices: noAddress }))).toBe('info');
    expect(checkoutGuard('review', base({ choices: noAddress }))).toBe('info');
  });

  it('review needs one shipping method per vendor, still offered, and a supported provider', () => {
    expect(checkoutGuard('review', base())).toBeNull();
    expect(
      checkoutGuard('review', base({ choices: { ...complete, shipping: { [V1]: ulid(12) } } })),
    ).toBe('shipping');
    // inactive / unknown method → stale pick
    expect(
      checkoutGuard(
        'review',
        base({ choices: { ...complete, shipping: { [V1]: ulid(13), [V2]: ulid(21) } } }),
      ),
    ).toBe('shipping');
    expect(checkoutGuard('review', base({ choices: { ...complete, provider: null } }))).toBe(
      'shipping',
    );
    const usd = [
      line(1, V1, { unitPrice: { amount: 1000, currency: 'USD' } }),
      line(2, V2, { unitPrice: { amount: 1000, currency: 'USD' } }),
    ];
    // VNPay can't charge USD
    expect(checkoutGuard('review', base({ lines: usd, shippingOptions: null }))).toBe('shipping');
  });
});

describe('providers', () => {
  it('VNPay is VND-only, Stripe takes both', () => {
    expect(supportedProviders('VND')).toEqual(['VNPAY', 'STRIPE']);
    expect(supportedProviders('USD')).toEqual(['STRIPE']);
    expect(resolveProvider('VNPAY', 'USD')).toBe('STRIPE');
    expect(resolveProvider('STRIPE', 'VND')).toBe('STRIPE');
    expect(resolveProvider(null, null)).toBeNull();
  });
});

describe('shipping resolution', () => {
  it('lists active methods cheapest first and preselects the cheapest', () => {
    expect(methodsForVendor(options, V1, 'VND').map((m) => m.name)).toEqual([
      'Standard',
      'Express',
    ]);
    expect(resolveShipping({}, [V1, V2], options, 'VND')).toEqual({
      [V1]: ulid(12),
      [V2]: ulid(21),
    });
  });

  it('keeps a still-valid pick and replaces a stale one', () => {
    expect(resolveShipping({ [V1]: ulid(11) }, [V1], options, 'VND')).toEqual({ [V1]: ulid(11) });
    expect(resolveShipping({ [V1]: ulid(99) }, [V1], options, 'VND')).toEqual({ [V1]: ulid(12) });
  });
});

describe('checkout body + idempotency fingerprint', () => {
  it('builds the body from payable lines and one method per vendor', () => {
    const body = buildCheckoutBody([...twoVendorLines, line(3, V1, { unavailable: true })], {
      ...complete,
      couponCodes: ['SAVE10'],
    });
    expect(body).toMatchObject({
      items: [
        { variantId: ulid(1), quantity: 1 },
        { variantId: ulid(2), quantity: 1 },
      ],
      shippingMethodIds: [ulid(12), ulid(21)],
      couponCodes: ['SAVE10'],
      provider: 'VNPAY',
      zaloOptIn: false,
    });
  });

  it('sends the Zalo opt-in and treats a change as a different request', () => {
    const off = buildCheckoutBody(twoVendorLines, complete);
    const on = buildCheckoutBody(twoVendorLines, { ...complete, zaloOptIn: true });
    if (!off || !on) throw new Error('bodies');
    expect(on.zaloOptIn).toBe(true);
    expect(checkoutFingerprint(on)).not.toBe(checkoutFingerprint(off));
  });

  it('is null while a vendor has no method or the address is missing', () => {
    expect(
      buildCheckoutBody(twoVendorLines, { ...complete, shipping: { [V1]: ulid(12) } }),
    ).toBeNull();
    expect(buildCheckoutBody(twoVendorLines, { ...complete, addressId: null })).toBeNull();
  });

  it('fingerprint is stable for the same request and changes with the body', () => {
    const a = buildCheckoutBody(twoVendorLines, complete);
    const b = buildCheckoutBody([...twoVendorLines].reverse(), complete);
    const c = buildCheckoutBody(twoVendorLines, { ...complete, couponCodes: ['X1'] });
    if (!a || !b || !c) throw new Error('bodies');
    expect(checkoutFingerprint(a)).toBe(checkoutFingerprint(b));
    expect(checkoutFingerprint(a)).not.toBe(checkoutFingerprint(c));
  });

  it('sanitizes untrusted stored choices', () => {
    expect(sanitizeChoices('nope')).toBe(EMPTY_CHOICES);
    expect(
      sanitizeChoices({
        addressId: 5,
        shipping: { [V1]: 'm1', bad: 3 },
        provider: 'PAYPAL',
        couponCodes: ['A', 'A', 7],
      }),
    ).toEqual({
      addressId: null,
      shipping: { [V1]: 'm1' },
      provider: null,
      couponCodes: ['A'],
      zaloOptIn: false,
    });
    expect(sanitizeChoices({ zaloOptIn: true }).zaloOptIn).toBe(true);
    expect(sanitizeChoices({ zaloOptIn: 'yes' }).zaloOptIn).toBe(false);
  });
});

describe('stepForError', () => {
  it.each([
    ['checkout.error.out-of-stock', 'cart'],
    ['checkout.error.price-changed', 'cart'],
    ['checkout.error.currency-mismatch', 'cart'],
    ['product.error.not-available', 'cart'],
    ['checkout.error.address-not-found', 'info'],
    ['checkout.error.shipping-method-missing', 'shipping'],
    ['checkout.error.shipping-method-invalid', 'shipping'],
    ['payment.error.provider-currency-unsupported', 'shipping'],
    ['coupon.error.expired', 'review'],
    ['coupon.error.not-found', 'review'],
    ['coupon.error.min-spend-not-met', 'review'],
    // Purchase limits are fixed by lowering a quantity in the cart; the unpaid-order caps by
    // nothing on the page (the message says what to do), so they stay on the review step.
    ['checkout.error.purchase-limit-exceeded', 'cart'],
    ['cart.error.purchase-limit-exceeded', 'cart'],
    ['checkout.error.too-many-unpaid-orders', null],
    ['checkout.error.too-many-recent-unpaid-orders', null],
    ['common.error.internal', null],
    [null, null],
  ] as const)('%s → %s', (code, step) => {
    expect(stepForError(code)).toBe(step);
  });
});

describe('describeError', () => {
  const retryAt = '2026-12-01T03:04:00.000Z';
  const capped = new ApiError(409, 'checkout.error.too-many-recent-unpaid-orders', {
    limit: 5,
    retryAt,
  });

  it.each(['en', 'vi'] as const)(
    'shows the rolling-cap refusal with retryAt formatted with its zone (%s)',
    (locale) => {
      const text = describeError(locale, capped);
      expect(text).toContain(formatDateTime(retryAt, locale, { withZone: true }));
      expect(text).toContain('GMT+7');
      expect(text).toContain('5');
      expect(text).not.toContain(retryAt);
      expect(text).not.toMatch(/\{\w+\}/);
    },
  );

  it('fills the purchase-limit params and leaves an unparsable retryAt as sent', () => {
    const limited = new ApiError(409, 'checkout.error.purchase-limit-exceeded', {
      productId: ulid(1),
      limit: 3,
      alreadyOrdered: 2,
    });
    const text = describeError('en', limited);
    expect(text).toContain('limit of 3 per customer');
    expect(text).not.toMatch(/\{\w+\}/);
    expect(displayParams('en', { retryAt: 'soon' })).toEqual({ retryAt: 'soon' });
    expect(displayParams('en', undefined)).toBeUndefined();
  });
});

describe('checkoutNoticeText (purchase limit names the product)', () => {
  const lines = [line(1, V1, { productName: 'Áo thun' })];
  const productId = lines[0]?.productId ?? '';
  const notice = (alreadyOrdered: number, limit = 3) => ({
    errorCode: 'checkout.error.purchase-limit-exceeded',
    params: { productId, limit, alreadyOrdered },
  });

  it('says nothing about other orders when none hold the product', () => {
    const text = checkoutNoticeText('en', notice(0), lines);
    expect(text).toBe(
      '“Áo thun”: the shop sells at most 3 per customer. Please lower its quantity.',
    );
    expect(checkoutNoticeText('vi', notice(0), lines)).not.toContain('0');
  });

  it('says how many more fit beside the other orders', () => {
    expect(checkoutNoticeText('en', notice(1), lines)).toContain(
      'your other orders already have 1, so you can add 2 more',
    );
    expect(checkoutNoticeText('vi', notice(1), lines)).toContain('chỉ thêm được 2');
  });

  it('asks to remove the product once the other orders hold the whole limit', () => {
    expect(checkoutNoticeText('en', notice(3), lines)).toContain('Remove it from your cart');
  });

  it('falls back to the translated error for an unknown product or another code', () => {
    const other = { ...notice(0), params: { productId: ulid(999), limit: 3, alreadyOrdered: 0 } };
    expect(checkoutNoticeText('en', other, lines)).toContain('limit of 3 per customer');
    const capped = {
      errorCode: 'checkout.error.too-many-recent-unpaid-orders',
      params: { limit: 5, retryAt: '2026-12-01T03:04:00.000Z' },
    };
    const text = checkoutNoticeText('en', capped, lines);
    expect(text).toContain('GMT+7');
    expect(text).not.toContain('2026-12-01T03:04');
  });
});

describe('describeAddRefusal', () => {
  it('names the limit, the stock or the currency rule', () => {
    expect(describeAddRefusal('en', 'limit-reached', 2)).toContain('(2)');
    expect(describeAddRefusal('vi', 'limit-reached', 2)).toContain('2 sản phẩm');
    expect(describeAddRefusal('en', 'out-of-stock', null)).toBe('Out of stock');
    expect(describeAddRefusal('en', 'currency-mismatch', null)).not.toBe('Out of stock');
  });
});

describe('price preview (T11.3)', () => {
  it('sends only the pricing part of a complete checkout, and nothing while incomplete', () => {
    expect(pricePreviewBody(twoVendorLines, { ...complete, couponCodes: ['SAVE10'] })).toEqual({
      items: [
        { variantId: ulid(1), quantity: 1 },
        { variantId: ulid(2), quantity: 1 },
      ],
      shippingMethodIds: [ulid(12), ulid(21)],
      couponCodes: ['SAVE10'],
    });
    expect(
      pricePreviewBody(twoVendorLines, { ...complete, shipping: { [V1]: ulid(12) } }),
    ).toBeNull();
  });

  it('keys a preview by its content, not by order; address / provider changes do not refetch', () => {
    const a = pricePreviewBody(twoVendorLines, { ...complete, couponCodes: ['A', 'B'] });
    const b = pricePreviewBody([...twoVendorLines].reverse(), {
      ...complete,
      couponCodes: ['B', 'A'],
      provider: 'STRIPE',
      addressId: ulid(901),
    });
    if (!a || !b) throw new Error('bodies expected');
    expect(pricePreviewKey(a)).toBe(pricePreviewKey(b));
    expect(pricePreviewKey(a)).not.toBe(pricePreviewKey({ ...a, couponCodes: ['A'] }));
  });

  it('shows the server totals (discount included) instead of the estimate', () => {
    const vnd = (amount: number) => ({ amount, currency: 'VND' as const });
    const preview = PricePreviewSchema.parse({
      currency: 'VND',
      subOrders: [],
      coupons: [{ code: 'SAVE10', scope: 'PLATFORM', vendorId: null, discount: vnd(20_000) }],
      itemsTotal: vnd(200_000),
      shippingTotal: vnd(55_000),
      discountTotal: vnd(20_000),
      grandTotal: vnd(235_000),
    });
    expect(
      previewTotals(preview, [line(1, V1, { quantity: 2 }), line(2, V2, { unavailable: true })]),
    ).toEqual({
      itemCount: 2,
      subtotal: vnd(200_000),
      shipping: vnd(55_000),
      discount: vnd(20_000),
      total: vnd(235_000),
    });
  });
});
