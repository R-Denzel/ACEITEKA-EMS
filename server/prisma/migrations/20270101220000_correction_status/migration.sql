-- CreateEnum
CREATE TYPE "CorrectionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'REPLACED');

-- AlterTable
ALTER TABLE "ResultCorrection" ADD COLUMN     "status" "CorrectionStatus" NOT NULL DEFAULT 'PENDING';

-- Corrections made before this column existed: approved ones have an approver, and only the newest open request stays open.
UPDATE "ResultCorrection" SET "status" = 'APPROVED' WHERE "approvedById" IS NOT NULL;
UPDATE "ResultCorrection" AS older SET "status" = 'REPLACED'
WHERE older."status" = 'PENDING' AND EXISTS (
  SELECT 1 FROM "ResultCorrection" AS newer
  WHERE newer."resultId" = older."resultId" AND (newer."createdAt", newer."id") > (older."createdAt", older."id")
);
