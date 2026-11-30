-- Plan 2026-11-30 T11.2 (G5, G6): sub-order SLA timestamps + refund reason, SLA windows in
-- platform settings, typed notifications. Generated with `prisma migrate diff` between schema
-- versions, plus the hand-written backfills below. Additive only.

-- CreateEnum
CREATE TYPE "SubOrderRefundReason" AS ENUM ('VENDOR_OUT_OF_STOCK', 'VENDOR_CANNOT_SHIP', 'VENDOR_PRICING_ERROR', 'VENDOR_OTHER', 'CUSTOMER_CHANGED_MIND', 'CUSTOMER_ORDERED_BY_MISTAKE', 'CUSTOMER_FOUND_BETTER_PRICE', 'CUSTOMER_OTHER', 'SLA_ACCEPT_EXPIRED', 'SLA_SHIP_EXPIRED');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('CRM', 'ORDER', 'PAYOUT', 'SYSTEM');

-- CreateEnum
CREATE TYPE "NotificationAudience" AS ENUM ('CUSTOMER', 'VENDOR');

-- AlterTable
ALTER TABLE "sub_orders" ADD COLUMN     "accept_reminder_sent_at" TIMESTAMP(3),
ADD COLUMN     "accepted_at" TIMESTAMP(3),
ADD COLUMN     "paid_at" TIMESTAMP(3),
ADD COLUMN     "refund_note" TEXT,
ADD COLUMN     "refund_reason" "SubOrderRefundReason";

-- Backfill (hand-written): the SLA clock of sub-orders already waiting for the shop starts at this
-- migration, so deploying never refunds a backlog at once (the shop gets a full window). Rows that
-- already left PAID / PROCESSING keep NULL (no deadline is derived from them).
UPDATE "sub_orders" SET "paid_at" = (now() AT TIME ZONE 'UTC') WHERE "status" = 'PAID';
UPDATE "sub_orders" SET "accepted_at" = (now() AT TIME ZONE 'UTC') WHERE "status" = 'PROCESSING';

-- AlterTable
ALTER TABLE "platform_settings" ADD COLUMN     "auto_deliver_days" INTEGER NOT NULL DEFAULT 14,
ADD COLUMN     "vendor_accept_hours" INTEGER NOT NULL DEFAULT 48,
ADD COLUMN     "vendor_ship_hours" INTEGER NOT NULL DEFAULT 72;

-- AlterTable (hand-edited): every existing notification was written by the CRM dispatcher, so
-- `type` is added with a temporary DEFAULT 'CRM' (backfill) and the default is then dropped — new
-- rows must name their type.
ALTER TABLE "notifications" ADD COLUMN     "audience" "NotificationAudience" NOT NULL DEFAULT 'CUSTOMER',
ADD COLUMN     "data" JSONB,
ADD COLUMN     "type" "NotificationType" NOT NULL DEFAULT 'CRM';
ALTER TABLE "notifications" ALTER COLUMN "type" DROP DEFAULT;

-- CreateIndex
CREATE INDEX "notifications_user_id_audience_created_at_idx" ON "notifications"("user_id", "audience", "created_at");
