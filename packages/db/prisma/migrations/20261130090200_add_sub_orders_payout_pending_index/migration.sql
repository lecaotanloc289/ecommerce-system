-- Sub-orders whose payout is still ahead (plan 2026-11-26 T10.3): paid, not cancelled / refunded,
-- `payout_released_at` NULL. Only the in-flight ones match, so the index stays small while
-- paid-out history grows. Two readers scanned that history before:
-- - `GET /v1/vendor/wallet` (`pending` = Σ net of these per vendor) read every paid sub-order of
--   the vendor through `sub_orders(vendor_id, status)` and dropped the paid-out ones;
-- - the worker's `release-payouts` candidate query (`status = 'COMPLETED' AND payout_released_at
--   IS NULL ORDER BY id`) walked `sub_orders_pkey` over the whole table to find the due rows.
-- Measured on 285k sub-orders (35k for one shop), median of 5: wallet 20-26 ms → 1.6 ms, payout
-- candidate batch 53-77 ms → 4.7 ms.
-- Hand-written: Prisma cannot model a partial index (packages/db/CLAUDE.md "Search-index drift" —
-- never confirm a generated migration that drops it). Additive.
CREATE INDEX "sub_orders_payout_pending_idx" ON "sub_orders" ("id")
  WHERE "payout_released_at" IS NULL
    AND "status" IN ('PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'COMPLETED');
