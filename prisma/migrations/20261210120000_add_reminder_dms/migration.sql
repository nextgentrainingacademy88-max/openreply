-- Reminder DMs (docs/reminders.md). Purely additive: new columns all have
-- defaults or are nullable, so existing campaigns keep both reminders OFF.

-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "followReminderDelayMinutes" INTEGER NOT NULL DEFAULT 180,
ADD COLUMN     "followReminderEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "followReminderMessage" TEXT,
ADD COLUMN     "itemName" TEXT,
ADD COLUMN     "linkReminderDelayMinutes" INTEGER NOT NULL DEFAULT 1200,
ADD COLUMN     "linkReminderEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "linkReminderMessage" TEXT;

-- CreateTable
CREATE TABLE "DmRecipient" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "automationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "commenterName" TEXT,
    "clickToken" TEXT NOT NULL,
    "followReminderDueAt" TIMESTAMP(3),
    "linkReminderDueAt" TIMESTAMP(3),
    "lastInteractionAt" TIMESTAMP(3),
    "linkSentAt" TIMESTAMP(3),
    "linkClickedAt" TIMESTAMP(3),
    "followReminderSentAt" TIMESTAMP(3),
    "linkReminderSentAt" TIMESTAMP(3),
    "reminderError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DmRecipient_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DmRecipient_clickToken_key" ON "DmRecipient"("clickToken");

-- CreateIndex
CREATE INDEX "DmRecipient_workspaceId_idx" ON "DmRecipient"("workspaceId");

-- CreateIndex
CREATE INDEX "DmRecipient_userId_idx" ON "DmRecipient"("userId");

-- CreateIndex
CREATE INDEX "DmRecipient_followReminderDueAt_idx" ON "DmRecipient"("followReminderDueAt");

-- CreateIndex
CREATE INDEX "DmRecipient_linkReminderDueAt_idx" ON "DmRecipient"("linkReminderDueAt");

-- CreateIndex
CREATE UNIQUE INDEX "DmRecipient_automationId_userId_key" ON "DmRecipient"("automationId", "userId");

-- AddForeignKey
ALTER TABLE "DmRecipient" ADD CONSTRAINT "DmRecipient_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DmRecipient" ADD CONSTRAINT "DmRecipient_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
