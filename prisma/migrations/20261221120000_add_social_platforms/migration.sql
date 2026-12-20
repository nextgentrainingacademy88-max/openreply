-- YouTube, Threads and TikTok comment replies (docs/social-replies.md).
-- Purely additive: new enum values and two nullable columns.

-- AlterEnum
ALTER TYPE "AccountPlatform" ADD VALUE 'YOUTUBE';
ALTER TYPE "AccountPlatform" ADD VALUE 'THREADS';
ALTER TYPE "AccountPlatform" ADD VALUE 'TIKTOK';

-- AlterTable
ALTER TABLE "InstagramAccount" ADD COLUMN     "refreshToken" TEXT,
ADD COLUMN     "refreshTokenExpiresAt" TIMESTAMP(3);
