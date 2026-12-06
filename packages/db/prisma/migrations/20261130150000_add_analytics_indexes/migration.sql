-- Range indexes for the compute-on-read analytics reports (plan 2026-11-30 T11.6, decision G11).
-- Every report filters on a Vietnam-day range of `created_at`; without these the platform and
-- shop reports scan the whole table on a cold cache key. Additive.
-- Generated with `prisma migrate diff` between schema versions (no drift statements).

-- CreateIndex
CREATE INDEX "orders_created_at_idx" ON "orders"("created_at");

-- CreateIndex
CREATE INDEX "sub_orders_created_at_idx" ON "sub_orders"("created_at");

-- CreateIndex
CREATE INDEX "sub_orders_vendor_id_created_at_idx" ON "sub_orders"("vendor_id", "created_at");

-- CreateIndex
CREATE INDEX "ledger_entries_account_created_at_idx" ON "ledger_entries"("account", "created_at");

-- CreateIndex
CREATE INDEX "refunds_created_at_idx" ON "refunds"("created_at");
