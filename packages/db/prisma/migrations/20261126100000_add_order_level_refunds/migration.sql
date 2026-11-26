-- Order-level refunds (plan 2026-11-26 T8.4 / H6): a Refund of a whole duplicate payment that is
-- tied to no sub-order. Additive: existing rows keep `sub_order_id` and get `order_id` NULL.
-- Generated with `prisma migrate diff` between schema versions (no drift statements), plus the
-- hand-written CHECK and partial unique index below.

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "order_id" TEXT,
ALTER COLUMN "sub_order_id" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "refunds_order_id_idx" ON "refunds"("order_id");

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Hand-written (Prisma cannot model partial indexes or CHECK constraints; see packages/db/CLAUDE.md drift warning)

-- A refund targets exactly one of: a sub-order (`sub_order_id`), or an order-level duplicate
-- payment (`order_id`; the payment is `payment_id`).
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_target_check" CHECK (
  ("sub_order_id" IS NOT NULL AND "order_id" IS NULL)
  OR ("sub_order_id" IS NULL AND "order_id" IS NOT NULL)
);

-- At most one non-FAILED order-level refund per payment: a duplicate payment is given back once
-- (a FAILED one may be retried). `refunds_sub_order_id_active_key` is untouched and ignores these
-- rows (their `sub_order_id` is NULL, and NULLs never conflict in a unique index).
CREATE UNIQUE INDEX "refunds_order_level_payment_id_active_key" ON "refunds"("payment_id") WHERE "sub_order_id" IS NULL AND "status" <> 'FAILED';
