-- Catalog search (plan 2026-11-26 T10.3): `GET /v1/search` ORs three conditions per translation —
-- `search_vector @@ query`, `q <% name` and `replace(slug, '-', ' ') LIKE '%folded q%'`. The first
-- two have GIN indexes, the slug one had none, so the planner could not use a BitmapOr and read
-- every `product_translations` row (computing `word_similarity` on each) for every search.
-- This trigram index on the same expression makes all three arms indexable.
-- Measured on 100k translations: 240-730 ms → 0.4-70 ms per search page.
-- Hand-written: Prisma cannot model an expression GIN index (packages/db/CLAUDE.md "Search-index
-- drift" — never confirm a generated migration that drops it). Additive.
CREATE INDEX "product_translations_slug_words_trgm_idx" ON "product_translations"
  USING GIN ((replace("slug", '-', ' ')) gin_trgm_ops);
