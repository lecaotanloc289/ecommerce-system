'use client';

import * as React from 'react';
import type { PricePreview, PricePreviewRequest } from '@repo/core';
import { previewPrice } from '@/lib/api/commerce';
import type { CartLineView } from '@/lib/cart';
import { pricePreviewKey } from '@/lib/checkout';

export interface PricePreviewState {
  /** The exact price for the current choices; null while loading, on error or without a body. */
  preview: PricePreview | null;
  /** The API refusal (`coupon.error.*`, `checkout.error.*`, …) for the current choices. */
  error: unknown;
  loading: boolean;
}

/**
 * Asks the API to price the current checkout choices (`POST /v1/cart/price-preview`, T11.3)
 * whenever items, shipping methods, coupon codes or the cart's unit prices change. Writes nothing server-side; a stale
 * reply (choices changed meanwhile) is ignored.
 */
export function usePricePreview(
  body: PricePreviewRequest | null,
  lines: readonly CartLineView[],
): PricePreviewState {
  const key = body ? pricePreviewKey(body, lines) : null;
  const [state, setState] = React.useState<{ key: string | null } & PricePreviewState>({
    key: null,
    preview: null,
    error: null,
    loading: false,
  });
  const bodyRef = React.useRef(body);
  // Declared before the fetch effect, so it runs first and the fetch reads this render's body.
  React.useEffect(() => {
    bodyRef.current = body;
  });

  React.useEffect(() => {
    const current = bodyRef.current;
    if (key === null || current === null) return;
    let cancelled = false;
    void previewPrice(current).then(
      (preview) => {
        if (!cancelled) setState({ key, preview, error: null, loading: false });
      },
      (error: unknown) => {
        if (!cancelled) setState({ key, preview: null, error, loading: false });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key]);

  if (key === null) return { preview: null, error: null, loading: false };
  // A reply for older choices is not shown while the new one loads.
  if (state.key !== key) return { preview: null, error: null, loading: true };
  return { preview: state.preview, error: state.error, loading: state.loading };
}
