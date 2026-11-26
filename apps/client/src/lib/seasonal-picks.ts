import type { ProductSort, ProductSummary, SeasonalEventCategory } from '@repo/core';

/** One page of visible products (`GET /v1/products`), by category or by sort. */
export type SeasonalProductLoader = (query: {
  categorySlug?: string;
  sort?: ProductSort;
  limit: number;
}) => Promise<ProductSummary[]>;

export interface SeasonalPicks {
  /** `featured` = from the event's categories, `top-rated` = the fallback. */
  source: 'featured' | 'top-rated';
  items: ProductSummary[];
  /** Where "View all" goes. */
  href: string;
}

/**
 * Products for an event's "picks": up to `limit` from its featured categories, in the admin's
 * category order (a category that fails to load counts as empty). When nothing is featured — or
 * the featured categories have nothing on sale — the best-rated products are shown instead, so
 * the section is only empty when the catalog is.
 */
export async function loadSeasonalPicks(
  categories: readonly SeasonalEventCategory[],
  load: SeasonalProductLoader,
  limit: number,
): Promise<SeasonalPicks> {
  const lists = await Promise.all(
    categories.map((category) => load({ categorySlug: category.slug, limit }).catch(() => [])),
  );
  const seen = new Set<string>();
  const featured = lists.flat().filter((p) => !seen.has(p.id) && seen.add(p.id));
  // "View all" opens the first category (in event order) that actually returned products.
  const firstWithProducts = categories[lists.findIndex((items) => items.length > 0)];
  if (featured.length > 0 && firstWithProducts) {
    return {
      source: 'featured',
      items: featured.slice(0, limit),
      href: `/categories/${firstWithProducts.slug}`,
    };
  }
  const topRated = await load({ sort: 'rating', limit }).catch(() => []);
  return { source: 'top-rated', items: topRated.slice(0, limit), href: '/search?sort=rating' };
}
