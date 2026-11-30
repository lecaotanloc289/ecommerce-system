import { CartLineInputSchema, type CartLineInput, type ProductDetail } from '@repo/core';
import {
  CartItemSnapshotSchema,
  addableQty,
  maxQtyFor,
  mixesCurrency,
  roomBlocker,
  roomFor,
  withLineMax,
  toCartSnapshot,
  type CartItemSnapshot,
  type CartLineView,
} from './cart';

/**
 * Pure guest-cart state (storefront CLAUDE.md §6), persisted in localStorage by
 * `CartProvider`. `lines` is exactly the `CartLineInput[]` that `POST /v1/cart/merge` takes
 * (T5.1); `items` is per-variant display data captured from the catalog API.
 */
export interface GuestCart {
  lines: CartLineInput[];
  items: CartItemSnapshot[];
}

export const EMPTY_CART: GuestCart = { lines: [], items: [] };

/**
 * `limit-reached` = the cart already holds the product's per-customer limit (all its variants);
 * `out-of-stock` also covers a line that already holds every unit left. Neither changes the cart.
 */
export type AddToCartResult = 'added' | 'out-of-stock' | 'currency-mismatch' | 'limit-reached';

type Quantities = ReadonlyMap<string, number>;
type Items = ReadonlyMap<string, CartItemSnapshot>;

const quantitiesOf = (cart: GuestCart) =>
  new Map<string, number>(cart.lines.map((l) => [l.variantId, l.quantity] as const));
const itemsOf = (cart: GuestCart) =>
  new Map<string, CartItemSnapshot>(cart.items.map((i) => [i.variantId, i] as const));

/**
 * Keep lines that have a snapshot, clamp to stock and to the product's per-customer limit — per
 * product, over all its variants (earlier lines keep their quantity first) — and drop what can't
 * be bought (qty < 1).
 */
function normalize(quantities: Quantities, items: Items): GuestCart {
  const lines: CartLineInput[] = [];
  const kept: CartItemSnapshot[] = [];
  const perProduct = new Map<string, number>();
  for (const [variantId, quantity] of quantities) {
    const item = items.get(variantId);
    if (!item) continue;
    const taken = perProduct.get(item.productId) ?? 0;
    const limitLeft = item.maxPerCustomer === null ? Infinity : item.maxPerCustomer - taken;
    const clamped = Math.min(quantity, maxQtyFor(item.stockAvailable), limitLeft);
    if (clamped < 1) continue;
    perProduct.set(item.productId, taken + clamped);
    lines.push({ variantId: item.variantId, quantity: clamped });
    kept.push(item);
  }
  return { lines, items: kept };
}

/**
 * Stored data is untrusted: keep well-formed lines (ULID variant id, integer quantity) that
 * have a valid snapshot, merge duplicates and clamp to stock. Anything else → empty cart.
 */
export function sanitizeCart(stored: unknown): GuestCart {
  if (typeof stored !== 'object' || stored === null) return EMPTY_CART;
  const rawLines = 'lines' in stored && Array.isArray(stored.lines) ? stored.lines : [];
  const rawItems = 'items' in stored && Array.isArray(stored.items) ? stored.items : [];
  const items = new Map<string, CartItemSnapshot>();
  for (const raw of rawItems) {
    const parsed = CartItemSnapshotSchema.safeParse(raw);
    if (parsed.success) items.set(parsed.data.variantId, parsed.data);
  }
  const quantities = new Map<string, number>();
  for (const raw of rawLines) {
    const parsed = CartLineInputSchema.safeParse(raw);
    if (!parsed.success || !items.has(parsed.data.variantId)) continue;
    const { variantId, quantity } = parsed.data;
    quantities.set(variantId, (quantities.get(variantId) ?? 0) + quantity);
  }
  return normalize(quantities, items);
}

/** Why `item` can't be added to `cart`, or null when it can. */
export function addBlocker(
  cart: GuestCart,
  item: CartItemSnapshot,
): Exclude<AddToCartResult, 'added'> | null {
  if (maxQtyFor(item.stockAvailable) < 1) return 'out-of-stock';
  // One order = one currency (roadmap D6): refuse to mix here rather than fail at checkout.
  if (mixesCurrency(cart.items, item)) return 'currency-mismatch';
  return roomBlocker(roomFor(cartViews(cart), item));
}

/**
 * Add `quantity` of a variant to its line, cut to what stock and the product's limit (all its
 * variants in the cart) still leave. Never lowers a line: when nothing fits the cart is unchanged.
 */
export function addItem(cart: GuestCart, item: CartItemSnapshot, quantity: number): GuestCart {
  if (addBlocker(cart, item)) return cart;
  const fits = Math.min(Math.max(1, quantity), addableQty(roomFor(cartViews(cart), item)));
  const quantities = quantitiesOf(cart);
  quantities.set(item.variantId, (quantities.get(item.variantId) ?? 0) + fits);
  const items = itemsOf(cart);
  items.set(item.variantId, item);
  return normalize(quantities, items);
}

/** Set a line's quantity (at least 1, at most the stock and the limit). Unknown variant → unchanged. */
export function setItemQuantity(cart: GuestCart, variantId: string, quantity: number): GuestCart {
  const quantities = quantitiesOf(cart);
  if (!quantities.has(variantId)) return cart;
  quantities.set(variantId, Number.isFinite(quantity) ? Math.max(1, Math.floor(quantity)) : 1);
  return normalize(quantities, itemsOf(cart));
}

export function removeItem(cart: GuestCart, variantId: string): GuestCart {
  return {
    lines: cart.lines.filter((l) => l.variantId !== variantId),
    items: cart.items.filter((i) => i.variantId !== variantId),
  };
}

/**
 * Result of re-reading one product: `product` null = 404 (gone → its lines are dropped);
 * `ok: false` = the lookup failed (network/5xx) → keep the old snapshot.
 */
export type ProductRefresh =
  | { slug: string; ok: true; product: ProductDetail | null }
  | { slug: string; ok: false };

/** Apply fresh product data: new price/stock/name, vanished variants removed, qty re-clamped. */
export function applyRefresh(cart: GuestCart, refreshed: readonly ProductRefresh[]): GuestCart {
  const items = itemsOf(cart);
  for (const r of refreshed) {
    if (!r.ok) continue;
    for (const item of cart.items) {
      if (item.productSlug !== r.slug) continue;
      const variant = r.product?.variants.find((v) => v.id === item.variantId);
      if (r.product && variant) items.set(item.variantId, toCartSnapshot(r.product, variant));
      else items.delete(item.variantId);
    }
  }
  return normalize(quantitiesOf(cart), items);
}

/** Lines joined with their snapshots, for display and totals. */
export function cartViews(cart: GuestCart): CartLineView[] {
  const items = itemsOf(cart);
  return withLineMax(
    cart.lines.flatMap((line) => {
      const item = items.get(line.variantId);
      return item ? [{ ...item, quantity: line.quantity, unavailable: false }] : [];
    }),
  );
}
