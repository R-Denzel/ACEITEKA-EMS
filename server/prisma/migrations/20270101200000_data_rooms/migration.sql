-- CreateEnum
CREATE TYPE "DataRoomKind" AS ENUM ('SHARED', 'EXAM_MATERIALS', 'ENTRY_FORMS', 'EXAMINER_DOCUMENTS');

-- CreateEnum
CREATE TYPE "DataRoomAccess" AS ENUM ('VIEW', 'DOWNLOAD', 'CONTRIBUTE');

-- AlterTable
ALTER TABLE "ActivityLog" ADD COLUMN     "dataRoomId" TEXT;

-- CreateTable
CREATE TABLE "DataRoom" (
    "id" TEXT NOT NULL,
    "kind" "DataRoomKind" NOT NULL DEFAULT 'SHARED',
    "systemKey" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "sessionId" TEXT,
    "opensAt" TIMESTAMP(3),
    "closesAt" TIMESTAMP(3),
    "namedOnly" BOOLEAN NOT NULL DEFAULT false,
    "lockedAt" TIMESTAMP(3),
    "lockReason" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataRoom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataRoomMember" (
    "id" TEXT NOT NULL,
    "roomId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "access" "DataRoomAccess" NOT NULL DEFAULT 'VIEW',
    "expiresAt" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3),
    "addedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataRoomMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DataRoomDocument" (
    "id" TEXT NOT NULL,
    "roomId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "originalName" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "viewable" BOOLEAN NOT NULL DEFAULT false,
    "releaseAt" TIMESTAMP(3),
    "withdrawnAt" TIMESTAMP(3),
    "withdrawReason" TEXT,
    "uploadedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DataRoomDocument_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DataRoom_systemKey_key" ON "DataRoom"("systemKey");

-- CreateIndex
CREATE INDEX "DataRoom_sessionId_idx" ON "DataRoom"("sessionId");

-- CreateIndex
CREATE INDEX "DataRoomMember_userId_idx" ON "DataRoomMember"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "DataRoomMember_roomId_userId_key" ON "DataRoomMember"("roomId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "DataRoomDocument_storageKey_key" ON "DataRoomDocument"("storageKey");

-- CreateIndex
CREATE INDEX "DataRoomDocument_roomId_createdAt_idx" ON "DataRoomDocument"("roomId", "createdAt");

-- CreateIndex
CREATE INDEX "ActivityLog_dataRoomId_createdAt_idx" ON "ActivityLog"("dataRoomId", "createdAt");

-- AddForeignKey
ALTER TABLE "DataRoom" ADD CONSTRAINT "DataRoom_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "ExaminationSession"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRoomMember" ADD CONSTRAINT "DataRoomMember_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "DataRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRoomMember" ADD CONSTRAINT "DataRoomMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRoomDocument" ADD CONSTRAINT "DataRoomDocument_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "DataRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DataRoomDocument" ADD CONSTRAINT "DataRoomDocument_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Give existing installations the new permission without re-running the seed.
INSERT INTO "Permission" ("id", "key", "description")
VALUES (gen_random_uuid()::text, 'datarooms.manage', 'Create and control data rooms, and see who opened each document')
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "RolePermission" ("roleId", "permissionId")
SELECT role."id", permission."id"
FROM "Role" AS role CROSS JOIN "Permission" AS permission
WHERE role."key" = 'exam_admin' AND permission."key" = 'datarooms.manage'
ON CONFLICT DO NOTHING;
