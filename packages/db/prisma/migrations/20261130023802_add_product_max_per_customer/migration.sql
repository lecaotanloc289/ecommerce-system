-- Vendor-set per-customer purchase limit of a product, all variants together (decision H12,
-- plan 2026-11-26-completion-and-hardening.md). Additive: existing rows get NULL = no limit.
-- Generated with `prisma migrate dev --create-only` on a throwaway database; the search-index drift
-- statements it adds (DROP of the GIN / trigram indexes, `search_vector DROP DEFAULT`) were removed
-- (packages/db/CLAUDE.md "Search-index drift"), plus the hand-written CHECK below.

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "max_per_customer" INTEGER;

-- Hand-written (Prisma cannot model CHECK constraints): NULL = no limit, otherwise 1..999 — the
-- same ceiling as one cart line (`@repo/core` MAX_PER_CUSTOMER_LIMIT / MAX_CART_LINE_QUANTITY).
ALTER TABLE "products" ADD CONSTRAINT "products_max_per_customer_check" CHECK (
  "max_per_customer" IS NULL OR ("max_per_customer" >= 1 AND "max_per_customer" <= 999)
);
