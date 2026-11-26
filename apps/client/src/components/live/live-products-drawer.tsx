'use client';

import { ShoppingBag } from 'lucide-react';
import type { ProductSummary } from '@repo/core';
import { Button, Drawer, DrawerContent, DrawerHeader, DrawerTitle, DrawerTrigger } from '@repo/ui';
import { PinnedProductCard } from './pinned-product-card';
import { useT } from '../../i18n/use-locale';

/** The session's products (line-up order) in a bottom drawer. */
export function LiveProductsDrawer({
  products,
  pinnedProductId,
}: {
  products: ProductSummary[];
  pinnedProductId: string | null;
}) {
  const t = useT();
  if (products.length === 0) return null;
  const title = t('live.productsInLive', { count: products.length });

  return (
    <Drawer>
      <DrawerTrigger asChild>
        <Button
          variant="outline"
          size="md"
          iconLeft={<ShoppingBag className="size-4" aria-hidden />}
        >
          {title}
        </Button>
      </DrawerTrigger>
      <DrawerContent side="bottom" className="max-h-[80vh] overflow-y-auto p-4">
        <DrawerHeader>
          <DrawerTitle className="font-heading text-h5">{title}</DrawerTitle>
        </DrawerHeader>
        <ul className="mt-2 flex flex-col gap-3">
          {products.map((product) => (
            <li key={product.id}>
              <PinnedProductCard product={product} highlighted={product.id === pinnedProductId} />
            </li>
          ))}
        </ul>
      </DrawerContent>
    </Drawer>
  );
}
