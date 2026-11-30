import type { Cart } from '@repo/core';
import { withLineMax, type CartLineView } from './cart';

/**
 * Flatten the server cart (lines grouped by vendor) into the same `CartLineView`s the guest
 * cart renders — group fields (`vendorName`, `vendorSlug`) are copied onto each line; `maxQty`
 * counts the product's other variants against its per-customer limit (`withLineMax`).
 */
export function cartToViews(cart: Cart): CartLineView[] {
  return withLineMax(
    cart.groups.flatMap((group) =>
      group.lines.map((line) => ({
        variantId: line.variantId,
        productId: line.productId,
        vendorId: line.vendorId,
        productName: line.productName,
        productSlug: line.productSlug,
        attributes: line.attributes,
        imageUrl: line.imageUrl,
        unitPrice: line.unitPrice,
        stockAvailable: line.stockAvailable,
        vendorName: group.vendorName,
        vendorSlug: group.vendorSlug,
        maxPerCustomer: line.maxPerCustomer,
        quantity: line.quantity,
        unavailable: line.unavailable,
      })),
    ),
  );
}
