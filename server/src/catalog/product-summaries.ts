import { toMoney } from '@repo/db';
import { ProductSummarySchema, type CatalogLocale, type ProductSummary } from '@repo/core';
import { round2 } from '../common/rating-summary';
import type { PrismaService } from '../prisma/prisma.service';
import { pickTranslation } from './locale';

/** Catalog visibility: an ACTIVE product of an ACTIVE vendor. */
export const VISIBLE_PRODUCT = { status: 'ACTIVE', vendor: { status: 'ACTIVE' } } as const;

/**
 * Product cards (`ProductSummary`) for `ids`, in the order given, rendered in `locale`. Products
 * that are not visible in the catalog (or have no translation) are left out. Shared by the
 * catalog lists and the public live-session detail.
 */
export async function loadProductSummaries(
  prisma: PrismaService,
  ids: readonly string[],
  locale: CatalogLocale,
): Promise<ProductSummary[]> {
  if (ids.length === 0) return [];
  const [products, ratings] = await Promise.all([
    prisma.client.product.findMany({
      where: { id: { in: [...ids] }, ...VISIBLE_PRODUCT },
      include: { translations: true },
    }),
    prisma.client.review.groupBy({
      by: ['productId'],
      where: { productId: { in: [...ids] } },
      _avg: { rating: true },
      _count: { _all: true },
    }),
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));
  const ratingById = new Map(ratings.map((r) => [r.productId, r]));

  return ids.flatMap((id) => {
    const product = byId.get(id);
    const tr = product ? pickTranslation(product.translations, locale) : undefined;
    if (!product || !tr) return [];
    const r = ratingById.get(id);
    return [
      ProductSummarySchema.parse({
        id: product.id,
        vendorId: product.vendorId,
        name: tr.name,
        slug: tr.slug,
        basePrice: toMoney(product.basePriceAmount, product.basePriceCurrency),
        primaryImageUrl: product.primaryImageUrl,
        rating: {
          average: r?._avg.rating ? round2(r._avg.rating) : null,
          count: r?._count._all ?? 0,
        },
      }),
    ];
  });
}
