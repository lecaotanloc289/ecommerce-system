-- Catalog list sorts (plan 2026-11-26 T10.3). `GET /v1/products?sort=rating` (the storefront home
-- page asks for it on every render) computed AVG(reviews.rating) for every visible product on
-- every page, and the price sorts sorted every visible product: no ORDER BY could use an index.
-- This migration keeps per-product review counters in `products` (maintained by a trigger) and adds
-- the partial indexes the rewritten `ProductsRepository.listVisibleIds` walks in order.
-- Measured on 50k products / 124k reviews (median of 5): sort=rating first page 347 ms → 0.1 ms,
-- price_asc 23 ms → 0.1 ms, deep pages (20k rows in) 5-560 ms → 0.1-0.8 ms.
-- Columns generated with `prisma migrate diff` between schema versions (no drift statements); the
-- rest is hand-written (packages/db/CLAUDE.md "Search-index drift": Prisma cannot model the
-- trigger, the expression index or the partial indexes — never confirm a migration dropping them).
-- Additive.

-- No review may change between the backfill and the trigger: block review writes until commit.
LOCK TABLE "reviews" IN SHARE ROW EXCLUSIVE MODE;

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "rating_count" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "rating_sum" INTEGER NOT NULL DEFAULT 0;

-- COUNT / SUM of `reviews.rating` per product, applied row by row. It only touches the two counters
-- (not `updated_at`: a review is not a product edit).
CREATE FUNCTION "products_apply_review_rating"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    UPDATE "products"
    SET "rating_count" = "rating_count" - 1, "rating_sum" = "rating_sum" - OLD."rating"
    WHERE "id" = OLD."product_id";
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    UPDATE "products"
    SET "rating_count" = "rating_count" + 1, "rating_sum" = "rating_sum" + NEW."rating"
    WHERE "id" = NEW."product_id";
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER "reviews_product_rating"
  AFTER INSERT OR DELETE OR UPDATE OF "product_id", "rating" ON "reviews"
  FOR EACH ROW EXECUTE FUNCTION "products_apply_review_rating"();
-- ALWAYS: also fires under `session_replication_role = replica` (test fixtures insert reviews that
-- way to skip FK checks), so the counters can never miss a row.
ALTER TABLE "reviews" ENABLE ALWAYS TRIGGER "reviews_product_rating";

-- Backfill.
UPDATE "products" p
SET "rating_count" = r.cnt, "rating_sum" = r.total
FROM (
  SELECT "product_id", COUNT(*)::int AS cnt, SUM("rating")::int AS total
  FROM "reviews"
  GROUP BY "product_id"
) r
WHERE r."product_id" = p."id";

-- sort=rating: average rounded to 2 dp (unrated = 0), newest first on ties. The expression must
-- stay identical to the one in ProductsRepository.listVisibleIds, or the planner cannot use it.
CREATE INDEX "products_active_rating_idx" ON "products"
  ((round("rating_sum"::numeric / greatest("rating_count", 1), 2)) DESC, "id" DESC)
  WHERE "status" = 'ACTIVE';

-- sort=price_asc / price_desc and price filters (always within one currency).
CREATE INDEX "products_active_price_idx" ON "products"
  ("base_price_currency", "base_price_amount", "id" DESC)
  WHERE "status" = 'ACTIVE';
