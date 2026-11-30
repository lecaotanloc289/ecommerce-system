-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'BANNED', 'DELETED');

-- AlterEnum
ALTER TYPE "ConsentSource" ADD VALUE 'ACCOUNT_DELETION';

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "banned_at" TIMESTAMP(3),
ADD COLUMN     "banned_by_id" TEXT,
ADD COLUMN     "banned_reason" TEXT,
ADD COLUMN     "deleted_at" TIMESTAMP(3),
ADD COLUMN     "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
ADD COLUMN     "terms_accepted_at" TIMESTAMP(3),
ADD COLUMN     "terms_version" TEXT;

-- AlterTable
ALTER TABLE "vendor_applications" ADD COLUMN     "seller_agreement_accepted_at" TIMESTAMP(3),
ADD COLUMN     "seller_agreement_version" TEXT;

-- CreateIndex
CREATE INDEX "users_banned_by_id_idx" ON "users"("banned_by_id");

-- AddForeignKey
ALTER TABLE "users" ADD CONSTRAINT "users_banned_by_id_fkey" FOREIGN KEY ("banned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

