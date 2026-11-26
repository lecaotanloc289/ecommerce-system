'use client';

import { Link } from '@/i18n/navigation';
import type { ProductSummary } from '@repo/core';
import { formatMoney } from '@repo/i18n';
import { QuickAdd } from '../product/product-card';
import { ProductImage } from '../product/product-image';
import { useLocale } from '../../i18n/use-locale';
import { cn } from '../../lib/utils';

/**
 * Compact product row: the "featured now" card when `highlighted`, a drawer row otherwise.
 * Links to the product page; "Add to cart" goes through `useCart` (one buyable variant → added,
 * several → the product page to pick one).
 */
export function PinnedProductCard({
  product,
  highlighted = false,
  className,
}: {
  product: ProductSummary;
  highlighted?: boolean;
  className?: string;
}) {
  const { locale, t } = useLocale();
  const href = `/product/${product.slug}`;

  return (
    <div
      className={cn(
        'flex items-start gap-3 rounded-lg border bg-bg-elevated p-3',
        highlighted ? 'border-brand-solid shadow-1' : 'border-border-subtle',
        className,
      )}
    >
      <Link href={href} className="shrink-0">
        <ProductImage
          src={product.primaryImageUrl}
          alt={product.name}
          className="size-16 rounded-md"
        />
      </Link>
      <div className="min-w-0 flex-1">
        {highlighted ? (
          <span className="text-caption font-semibold uppercase tracking-wide text-brand-text">
            {t('live.pinnedProduct')}
          </span>
        ) : null}
        <Link href={href} className="block hover:text-brand-text">
          <h3 className="line-clamp-1 text-body-m font-medium text-text-primary">{product.name}</h3>
        </Link>
        <span className="text-body-m font-bold text-text-price">
          {formatMoney(product.basePrice, locale)}
        </span>
        <QuickAdd product={product} label={t('common.addToCart')} />
      </div>
    </div>
  );
}
