-- AlterTable
ALTER TABLE "vendors" ADD COLUMN     "banner_url" TEXT,
ADD COLUMN     "return_policy_en" TEXT,
ADD COLUMN     "return_policy_vi" TEXT,
ADD COLUMN     "shipping_policy_en" TEXT,
ADD COLUMN     "shipping_policy_vi" TEXT,
ADD COLUMN     "support_hours" TEXT;

-- AlterTable
ALTER TABLE "categories" ADD COLUMN     "archived_at" TIMESTAMP(3);

