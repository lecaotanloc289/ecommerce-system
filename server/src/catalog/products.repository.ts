import { Injectable } from '@nestjs/common';
import type { Currency, ProductSort } from '@repo/core';
import { PrismaService } from '../prisma/prisma.service';

export interface ProductIdFilters {
  /** Category ids to match (a category and its descendants); `null` = no category filter. */
  categoryIds: readonly string[] | null;
  vendorSlug: string | null;
  currency: Currency | null;
  minPrice: number | null;
  maxPrice: number | null;
  sort: ProductSort;
  cursor: string | null;
  /** Rows to fetch (page size + 1 look-ahead). */
  take: number;
}

interface IdRow {
  id: string;
}

/** Escapes `\`, `%` and `_` so user text is matched literally by `LIKE ... ESCAPE '\'`. */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

/** Lowercase, strip diacritics (incl. đ) and collapse separators to single spaces. */
export function foldForSlugMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Raw SQL for the two catalog queries Prisma cannot express (sort-key keyset pagination and
 * full-text/trigram search). Every value is a bound parameter of a `$queryRaw` tagged template —
 * never string concatenation. Both return product ids only; callers hydrate with Prisma.
 */
@Injectable()
export class ProductsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Visible (ACTIVE product of ACTIVE vendor) ids in sort order, keyset-paginated by `cursor`
   * (the last id of the previous page): newest = id DESC; price_asc / price_desc = base price
   * then id DESC; rating = average rating rounded to 2 dp (unrated = 0) DESC then id DESC. The
   * cursor product's key is read without the visibility filter, so paging survives it being
   * hidden; an unknown cursor gives an empty page.
   *
   * One static query whose sort-specific parts are `CASE`s on the bound `sort`. Postgres plans it
   * per call with the values (custom plan), folds those `CASE`s away and is left with a plain
   * `ORDER BY` + keyset bound that the partial indexes walk in order — `products_pkey` (newest),
   * `products_active_price_idx`, `products_active_rating_idx` (migration
   * `add_product_rating_counters`) — so a page reads ~`take` rows instead of sorting every visible
   * product. The rating key must stay character-for-character the index expression;
   * `rating_count` / `rating_sum` are kept by a DB trigger on `reviews`.
   */
  async listVisibleIds(f: ProductIdFilters): Promise<string[]> {
    const categoryIds = f.categoryIds === null ? null : [...f.categoryIds];
    const rows = await this.prisma.client.$queryRaw<IdRow[]>`
      WITH cur AS (
        SELECT p.base_price_amount AS price,
          round(p.rating_sum::numeric / greatest(p.rating_count, 1), 2) AS rating
        FROM products p WHERE p.id = ${f.cursor}::text
      )
      SELECT p.id
      FROM products p
      JOIN vendors v ON v.id = p.vendor_id
      WHERE p.status = 'ACTIVE' AND v.status = 'ACTIVE'
        AND (${f.vendorSlug}::text IS NULL OR v.slug = ${f.vendorSlug}::text)
        AND (${categoryIds}::text[] IS NULL OR EXISTS (
          SELECT 1 FROM product_categories pc
          WHERE pc.product_id = p.id AND pc.category_id = ANY(${categoryIds}::text[])))
        AND (${f.currency}::text IS NULL OR p.base_price_currency = ${f.currency}::"Currency")
        AND (${f.minPrice}::bigint IS NULL OR p.base_price_amount >= ${f.minPrice}::bigint)
        AND (${f.maxPrice}::bigint IS NULL OR p.base_price_amount <= ${f.maxPrice}::bigint)
        AND (${f.cursor}::text IS NULL OR (EXISTS (SELECT 1 FROM cur) AND CASE ${f.sort}::text
          WHEN 'price_asc' THEN p.base_price_amount >= (SELECT price FROM cur)
            AND (p.base_price_amount > (SELECT price FROM cur) OR p.id < ${f.cursor}::text)
          WHEN 'price_desc' THEN p.base_price_amount <= (SELECT price FROM cur)
            AND (p.base_price_amount < (SELECT price FROM cur) OR p.id < ${f.cursor}::text)
          WHEN 'rating' THEN
            round(p.rating_sum::numeric / greatest(p.rating_count, 1), 2) <= (SELECT rating FROM cur)
            AND (round(p.rating_sum::numeric / greatest(p.rating_count, 1), 2) < (SELECT rating FROM cur)
              OR p.id < ${f.cursor}::text)
          ELSE p.id < ${f.cursor}::text
        END))
      ORDER BY
        CASE WHEN ${f.sort}::text = 'price_asc' THEN p.base_price_amount END ASC,
        CASE WHEN ${f.sort}::text = 'price_desc' THEN p.base_price_amount END DESC,
        CASE WHEN ${f.sort}::text = 'rating'
          THEN round(p.rating_sum::numeric / greatest(p.rating_count, 1), 2) END DESC,
        p.id DESC
      LIMIT ${f.take}::int`;
    return rows.map((row) => row.id);
  }

  /**
   * Visible product ids matching `q`, best first (rank DESC, id DESC), keyset-paginated like
   * `listVisibleIds`. A product matches when, in ANY of its translations, (a) the generated
   * `search_vector` matches `websearch_to_tsquery('simple', q)` (accent-sensitive), (b) `q` is
   * word-similar to the name (pg_trgm `<%`, typo tolerant), or (c) the accent-folded query is a
   * substring of the (already ASCII) slug — this is what makes unaccented Vietnamese work, since
   * the DB has no `unaccent` extension. Each arm is GIN-indexed (the slug one by
   * `product_translations_slug_words_trgm_idx` on exactly `replace(slug, '-', ' ')`), so the
   * planner ORs three index scans instead of reading every translation.
   */
  async searchVisibleIds(q: string, cursor: string | null, take: number): Promise<string[]> {
    const folded = escapeLike(foldForSlugMatch(q));
    const slugPattern = `%${folded}%`;
    const rows = await this.prisma.client.$queryRaw<IdRow[]>`
      WITH cur AS (
        SELECT MAX(ROUND((
            ts_rank(pt.search_vector, websearch_to_tsquery('simple', ${q}::text))
            + word_similarity(${q}::text, pt.name)
            + CASE WHEN ${folded}::text <> '' AND replace(pt.slug, '-', ' ') LIKE ${slugPattern}::text ESCAPE '\\'
                   THEN 0.5 ELSE 0 END
          )::numeric, 4)) AS rank
        FROM product_translations pt WHERE pt.product_id = ${cursor}::text
      ), matches AS (
        SELECT p.id,
          MAX(ROUND((
            ts_rank(pt.search_vector, websearch_to_tsquery('simple', ${q}::text))
            + word_similarity(${q}::text, pt.name)
            + CASE WHEN ${folded}::text <> '' AND replace(pt.slug, '-', ' ') LIKE ${slugPattern}::text ESCAPE '\\'
                   THEN 0.5 ELSE 0 END
          )::numeric, 4)) AS rank
        FROM product_translations pt
        JOIN products p ON p.id = pt.product_id
        JOIN vendors v ON v.id = p.vendor_id
        WHERE p.status = 'ACTIVE' AND v.status = 'ACTIVE'
          AND (
            pt.search_vector @@ websearch_to_tsquery('simple', ${q}::text)
            OR ${q}::text <% pt.name
            OR (${folded}::text <> '' AND replace(pt.slug, '-', ' ') LIKE ${slugPattern}::text ESCAPE '\\')
          )
        GROUP BY p.id
      )
      SELECT m.id FROM matches m
      WHERE ${cursor}::text IS NULL
        OR m.rank < (SELECT rank FROM cur)
        OR (m.rank = (SELECT rank FROM cur)
            AND m.id < ${cursor}::text)
      ORDER BY m.rank DESC, m.id DESC
      LIMIT ${take}::int`;
    return rows.map((row) => row.id);
  }
}
