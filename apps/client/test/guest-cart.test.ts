import { describe, expect, it } from 'vitest';
import { ProductDetailSchema, type ProductDetail } from '@repo/core';
import {
  addableQty,
  attributesLabel,
  computeTotals,
  defaultVariant,
  maxQtyFor,
  MAX_LINE_QTY,
  roomBlocker,
  roomFor,
  toCartSnapshot,
  variantLabel,
  withLineMax,
  type CartItemSnapshot,
} from '../src/lib/cart';
import {
  EMPTY_CART,
  addBlocker,
  addItem,
  applyRefresh,
  cartViews,
  removeItem,
  sanitizeCart,
  setItemQuantity,
} from '../src/lib/guest-cart';

const ulid = (n: number) => `01JD${String(n).padStart(22, '0')}`;

function product(
  overrides: {
    variants?: { id: number; price: number; stock: number; size?: string }[];
    currency?: 'VND' | 'USD';
    slug?: string;
    name?: string;
    maxPerCustomer?: number | null;
  } = {},
): ProductDetail {
  const currency = overrides.currency ?? 'VND';
  const variants = overrides.variants ?? [{ id: 11, price: 199_000, stock: 5, size: 'M' }];
  return ProductDetailSchema.parse({
    id: ulid(1),
    vendorId: ulid(2),
    status: 'ACTIVE',
    name: overrides.name ?? 'Basic Tee',
    slug: overrides.slug ?? 'basic-tee',
    description: 'Cotton t-shirt',
    basePrice: { amount: 199_000, currency },
    primaryImageUrl: null,
    images: [],
    categoryIds: [],
    variants: variants.map((v) => ({
      id: ulid(v.id),
      productId: ulid(1),
      sku: `SKU-${v.id}`,
      attributes: v.size ? { size: v.size } : {},
      price: { amount: v.price, currency },
      stockAvailable: v.stock,
    })),
    vendor: {
      id: ulid(2),
      slug: 'vendor-a',
      displayName: 'Vendor A',
      logoUrl: null,
      description: null,
    },
    rating: { average: null, count: 0, distribution: [0, 0, 0, 0, 0] },
    maxPerCustomer: overrides.maxPerCustomer ?? null,
  });
}

function snapshot(p: ProductDetail, index = 0): CartItemSnapshot {
  const variant = p.variants[index];
  if (!variant) throw new Error('no variant');
  return toCartSnapshot(p, variant);
}

describe('variant helpers', () => {
  it('labels variants by attribute values, falling back to the SKU', () => {
    expect(variantLabel({ attributes: { size: 'M', color: 'black' }, sku: 'X' })).toBe('M / black');
    expect(variantLabel({ attributes: {}, sku: 'MUG-WHT-350' })).toBe('MUG-WHT-350');
    expect(attributesLabel({})).toBe('');
  });

  it('preselects the first in-stock variant', () => {
    const p = product({
      variants: [
        { id: 11, price: 1, stock: 0 },
        { id: 12, price: 2, stock: 3 },
      ],
    });
    expect(defaultVariant(p)?.id).toBe(ulid(12));
    const soldOut = product({ variants: [{ id: 11, price: 1, stock: 0 }] });
    expect(defaultVariant(soldOut)?.id).toBe(ulid(11));
  });

  it('snapshots the selected variant price, not the base price', () => {
    const p = product({ variants: [{ id: 11, price: 250_000, stock: 2, size: 'L' }] });
    expect(snapshot(p)).toMatchObject({
      variantId: ulid(11),
      productName: 'Basic Tee',
      unitPrice: { amount: 250_000, currency: 'VND' },
      vendorName: 'Vendor A',
      vendorSlug: 'vendor-a',
      stockAvailable: 2,
    });
  });
});

describe('guest cart', () => {
  it('stores lines as { variantId, quantity } and sums repeated adds, clamped to stock', () => {
    const item = snapshot(product({ variants: [{ id: 11, price: 100, stock: 3 }] }));
    let cart = addItem(EMPTY_CART, item, 2);
    cart = addItem(cart, item, 2);
    expect(cart.lines).toEqual([{ variantId: ulid(11), quantity: 3 }]);
    expect(cartViews(cart)[0]).toMatchObject({ quantity: 3, maxQty: 3 });
  });

  it('refuses sold-out variants and a second currency (one order = one currency)', () => {
    const soldOut = snapshot(product({ variants: [{ id: 11, price: 100, stock: 0 }] }));
    expect(addBlocker(EMPTY_CART, soldOut)).toBe('out-of-stock');
    const vnd = addItem(EMPTY_CART, snapshot(product()), 1);
    const usd = snapshot(
      product({ currency: 'USD', variants: [{ id: 21, price: 999, stock: 4 }] }),
    );
    expect(addBlocker(vnd, usd)).toBe('currency-mismatch');
    expect(addItem(vnd, usd, 1)).toBe(vnd);
  });

  it('setItemQuantity keeps 1..stock; removeItem drops the line and its snapshot', () => {
    const cart = addItem(EMPTY_CART, snapshot(product()), 1);
    expect(setItemQuantity(cart, ulid(11), 0).lines[0]?.quantity).toBe(1);
    expect(setItemQuantity(cart, ulid(11), 50).lines[0]?.quantity).toBe(5);
    expect(setItemQuantity(cart, ulid(99), 2)).toBe(cart);
    expect(removeItem(cart, ulid(11))).toEqual(EMPTY_CART);
  });

  it('sanitizes untrusted storage: bad lines, missing snapshots, duplicates, legacy format', () => {
    const item = snapshot(product());
    const stored = {
      lines: [
        { variantId: ulid(11), quantity: 2 },
        { variantId: ulid(11), quantity: 2 },
        { variantId: 'p1-body', quantity: 1 },
        { variantId: ulid(12), quantity: 1 },
        { variantId: ulid(11), quantity: 1.5 },
      ],
      items: [item, { variantId: ulid(13), productName: '' }],
    };
    expect(sanitizeCart(stored).lines).toEqual([{ variantId: ulid(11), quantity: 4 }]);
    expect(sanitizeCart([{ productId: 'p1', qty: 1 }])).toEqual(EMPTY_CART);
    expect(sanitizeCart('garbage')).toEqual(EMPTY_CART);
  });

  it('refresh updates price/name/stock, drops vanished products, keeps failed lookups', () => {
    const tee = product();
    const mug = product({
      slug: 'white-ceramic-mug',
      name: 'Mug',
      variants: [{ id: 31, price: 89_000, stock: 9 }],
    });
    const candle = product({
      slug: 'nen-thom',
      name: 'Candle',
      variants: [{ id: 41, price: 50_000, stock: 9 }],
    });
    let cart = addItem(EMPTY_CART, snapshot(tee), 4);
    cart = addItem(cart, snapshot(mug), 1);
    cart = addItem(cart, snapshot(candle), 1);

    const teeNow = product({
      name: 'Áo thun',
      variants: [{ id: 11, price: 179_000, stock: 2, size: 'M' }],
    });
    const next = applyRefresh(cart, [
      { slug: 'basic-tee', ok: true, product: teeNow },
      { slug: 'white-ceramic-mug', ok: true, product: null },
      { slug: 'nen-thom', ok: false },
    ]);

    const views = cartViews(next);
    expect(views.map((v) => v.productName)).toEqual(['Áo thun', 'Candle']);
    expect(views[0]).toMatchObject({
      quantity: 2,
      unitPrice: { amount: 179_000, currency: 'VND' },
    });
  });

  it('ignores a shipping fee in another currency than the cart (estimate only)', () => {
    const usd = snapshot(
      product({ currency: 'USD', variants: [{ id: 21, price: 1999, stock: 4 }] }),
    );
    const lines = cartViews(addItem(EMPTY_CART, usd, 2));
    const totals = computeTotals(lines, [{ amount: 60_000, currency: 'VND' }]);
    expect(totals).toMatchObject({
      subtotal: { amount: 3998, currency: 'USD' },
      shipping: { amount: 0, currency: 'USD' },
      discount: { amount: 0, currency: 'USD' },
      total: { amount: 3998, currency: 'USD' },
    });
  });

  it('adds the chosen shipping fees and skips unavailable lines in the estimate', () => {
    const cart = addItem(EMPTY_CART, snapshot(product()), 2);
    const [line] = cartViews(cart);
    if (!line) throw new Error('no line');
    const totals = computeTotals(
      [line, { ...line, unavailable: true }],
      [
        { amount: 30_000, currency: 'VND' },
        { amount: 20_000, currency: 'VND' },
      ],
    );
    expect(totals).toMatchObject({
      itemCount: 2,
      subtotal: { amount: 398_000, currency: 'VND' },
      shipping: { amount: 50_000, currency: 'VND' },
      total: { amount: 448_000, currency: 'VND' },
    });
  });

  it('totals the resolved lines in integer minor units', () => {
    const cart = addItem(
      EMPTY_CART,
      snapshot(product({ variants: [{ id: 11, price: 199_000, stock: 9 }] })),
      3,
    );
    const totals = computeTotals(cartViews(cart), []);
    expect(totals).toMatchObject({ itemCount: 3, subtotal: { amount: 597_000, currency: 'VND' } });
  });

  it('has no totals while nothing is payable (no currency to total in)', () => {
    expect(computeTotals([], [{ amount: 30_000, currency: 'VND' }])).toBeNull();
    const [line] = cartViews(addItem(EMPTY_CART, snapshot(product()), 1));
    if (!line) throw new Error('no line');
    expect(computeTotals([{ ...line, unavailable: true }], [])).toBeNull();
  });
});

describe('per-customer purchase limit (decision H12)', () => {
  it('maxQtyFor never offers more than min(stock, limit)', () => {
    expect(maxQtyFor(5)).toBe(5);
    expect(maxQtyFor(5, null)).toBe(5);
    expect(maxQtyFor(5, 2)).toBe(2);
    expect(maxQtyFor(1, 3)).toBe(1);
    expect(maxQtyFor(0, 3)).toBe(0);
    expect(maxQtyFor(5_000)).toBe(MAX_LINE_QTY);
  });

  it('snapshots the limit and clamps adds, quantity changes and views to it', () => {
    const item = snapshot(
      product({ maxPerCustomer: 2, variants: [{ id: 11, price: 1, stock: 5 }] }),
    );
    expect(item.maxPerCustomer).toBe(2);
    let cart = addItem(EMPTY_CART, item, 3);
    expect(cart.lines).toEqual([{ variantId: ulid(11), quantity: 2 }]);
    cart = setItemQuantity(cart, ulid(11), 9);
    expect(cart.lines[0]?.quantity).toBe(2);
    expect(cartViews(cart)[0]).toMatchObject({ quantity: 2, maxQty: 2, maxPerCustomer: 2 });
  });

  it('keeps snapshots stored before the field existed (no limit) and refresh brings it in', () => {
    const { maxPerCustomer, ...legacy } = snapshot(product());
    expect(maxPerCustomer).toBeNull();
    const stored = { lines: [{ variantId: ulid(11), quantity: 4 }], items: [legacy] };
    const cart = sanitizeCart(stored);
    expect(cart.lines).toEqual([{ variantId: ulid(11), quantity: 4 }]);

    const limited = product({ maxPerCustomer: 1 });
    const next = applyRefresh(cart, [{ slug: 'basic-tee', ok: true, product: limited }]);
    expect(cartViews(next)[0]).toMatchObject({ quantity: 1, maxQty: 1, maxPerCustomer: 1 });
  });

  const twoSizes = (maxPerCustomer: number | null) =>
    product({
      maxPerCustomer,
      variants: [
        { id: 11, price: 1, stock: 9, size: 'M' },
        { id: 12, price: 1, stock: 9, size: 'L' },
      ],
    });

  it('counts every variant of the product: limit-reached, and the cart is left as it was', () => {
    const p = twoSizes(3);
    let cart = addItem(EMPTY_CART, snapshot(p, 0), 2);
    cart = addItem(cart, snapshot(p, 1), 5);
    expect(cart.lines).toEqual([
      { variantId: ulid(11), quantity: 2 },
      { variantId: ulid(12), quantity: 1 },
    ]);
    expect(addBlocker(cart, snapshot(p, 0))).toBe('limit-reached');
    expect(addBlocker(cart, snapshot(p, 1))).toBe('limit-reached');
    expect(addItem(cart, snapshot(p, 1), 1)).toBe(cart);
    // Each line's picker leaves room for the other size.
    expect(cartViews(cart).map((v) => v.maxQty)).toEqual([2, 1]);
  });

  it('never lowers a line when the shop lowered the limit; refresh does the clamping', () => {
    const cart = addItem(EMPTY_CART, snapshot(twoSizes(5)), 4);
    const lowered = snapshot(twoSizes(2));
    expect(addBlocker(cart, lowered)).toBe('limit-reached');
    expect(addItem(cart, lowered, 1).lines).toEqual([{ variantId: ulid(11), quantity: 4 }]);
  });

  it('a line already holding every unit left is out-of-stock, not "added"', () => {
    const item = snapshot(product({ variants: [{ id: 11, price: 1, stock: 2 }] }));
    const cart = addItem(EMPTY_CART, item, 2);
    expect(addBlocker(cart, item)).toBe('out-of-stock');
    expect(addItem(cart, item, 1)).toBe(cart);
  });

  it('sanitize / refresh clamp per product across variants (earlier lines first)', () => {
    const p = twoSizes(3);
    const stored = {
      lines: [
        { variantId: ulid(11), quantity: 2 },
        { variantId: ulid(12), quantity: 2 },
      ],
      items: [snapshot(p, 0), snapshot(p, 1)],
    };
    expect(sanitizeCart(stored).lines).toEqual([
      { variantId: ulid(11), quantity: 2 },
      { variantId: ulid(12), quantity: 1 },
    ]);
    const one = applyRefresh(sanitizeCart(stored), [
      { slug: 'basic-tee', ok: true, product: twoSizes(2) },
    ]);
    expect(one.lines).toEqual([{ variantId: ulid(11), quantity: 2 }]);
  });

  it('roomFor / addableQty / roomBlocker: what still fits beside the cart, floored at 0', () => {
    const item = { variantId: 'a', productId: 'p', stockAvailable: 5, maxPerCustomer: 4 };
    const lines = [
      { variantId: 'a', productId: 'p', quantity: 1 },
      { variantId: 'b', productId: 'p', quantity: 2 },
      { variantId: 'c', productId: 'q', quantity: 9 },
    ];
    expect(roomFor(lines, item)).toEqual({ stock: 4, limit: 1 });
    expect(addableQty(roomFor(lines, item))).toBe(1);
    expect(roomFor(lines, { ...item, maxPerCustomer: 2 })).toEqual({ stock: 4, limit: 0 });
    expect(roomBlocker(roomFor(lines, { ...item, maxPerCustomer: 2 }))).toBe('limit-reached');
    expect(roomFor(lines, { ...item, maxPerCustomer: null })).toEqual({ stock: 4, limit: null });
    expect(roomBlocker({ stock: 0, limit: null })).toBe('out-of-stock');
    expect(roomBlocker({ stock: 1, limit: 1 })).toBeNull();
  });

  it('withLineMax gives each server line the room its product’s other lines leave', () => {
    const p = twoSizes(4);
    const view = (index: number, quantity: number) => ({
      ...snapshot(p, index),
      quantity,
      unavailable: false,
    });
    expect(withLineMax([view(0, 1), view(1, 2)]).map((l) => l.maxQty)).toEqual([2, 3]);
    // Over a lowered limit: each line can only go down to fit beside the other.
    expect(withLineMax([view(0, 3), view(1, 3)]).map((l) => l.maxQty)).toEqual([1, 1]);
  });
});
