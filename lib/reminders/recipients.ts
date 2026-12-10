/**
 * Recipient bookkeeping for reminder DMs (docs/reminders.md).
 *
 * Every function here is best effort and NEVER throws: they run right after a
 * DM was delivered (or right before one is sent), and a database hiccup must
 * not fail the job, because BullMQ would retry it and send the DM again.
 */

import { prisma } from "@/lib/db/client";
import { generateClickToken } from "@/lib/tracking/server";
import { addMinutes, fitsInWindow } from "@/lib/reminders/policy";

export type RecipientRef = {
  id: string;
  clickToken: string;
  lastInteractionAt: Date | null;
};

type AutomationRef = { id: string; workspaceId: string };

function logBookkeepingError(what: string, error: unknown) {
  console.log(
    `[Reminders] ${what} failed:`,
    error instanceof Error ? error.message : error
  );
}

/**
 * Find or create the person's row for a campaign and, for a real tap or
 * message, move `lastInteractionAt` forward (never back: a retried job is
 * processed late, and the window must not shrink because of it).
 *
 * Returns null when the database is unavailable; callers then send the normal
 * untokenised link, so a failure here can never stop the DM.
 */
export async function touchRecipient(params: {
  automation: AutomationRef;
  userId: string;
  commenterName?: string | null;
  /** When the person tapped or wrote. Omit for a read fallback (no real tap). */
  interactionAt?: Date | null;
}): Promise<RecipientRef | null> {
  const { automation, userId, commenterName, interactionAt } = params;
  const where = {
    automationId_userId: { automationId: automation.id, userId },
  };

  try {
    const row = await prisma.dmRecipient.upsert({
      where,
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        userId,
        commenterName: commenterName ?? null,
        clickToken: generateClickToken(),
        lastInteractionAt: interactionAt ?? null,
      },
      update: {},
      select: { id: true, clickToken: true, lastInteractionAt: true },
    });

    if (
      interactionAt &&
      (!row.lastInteractionAt || row.lastInteractionAt < interactionAt)
    ) {
      await prisma.dmRecipient.updateMany({
        where: {
          id: row.id,
          OR: [
            { lastInteractionAt: null },
            { lastInteractionAt: { lt: interactionAt } },
          ],
        },
        data: { lastInteractionAt: interactionAt },
      });
      return { ...row, lastInteractionAt: interactionAt };
    }
    return row;
  } catch (error) {
    logBookkeepingError("recipient upsert", error);
    try {
      return await prisma.dmRecipient.findUnique({
        where,
        select: { id: true, clickToken: true, lastInteractionAt: true },
      });
    } catch {
      return null;
    }
  }
}

/**
 * An inbound DM opens the window for every campaign row of that person on this
 * account, whether or not any campaign has a DM trigger.
 */
export async function recordInboundMessage(params: {
  instagramAccountId: string;
  senderId: string;
  at: Date;
}): Promise<void> {
  try {
    await prisma.dmRecipient.updateMany({
      where: {
        userId: params.senderId,
        automation: {
          instagramAccount: { instagramId: params.instagramAccountId },
        },
        OR: [
          { lastInteractionAt: null },
          { lastInteractionAt: { lt: params.at } },
        ],
      },
      data: { lastInteractionAt: params.at },
    });
  } catch (error) {
    logBookkeepingError("inbound message touch", error);
  }
}

/**
 * The tap ended in the follow prompt: start the follow reminder clock, once.
 * Only if nothing is scheduled yet and the reminder was never sent.
 */
export async function scheduleFollowReminder(params: {
  recipient: RecipientRef | null;
  delayMinutes: number;
  now?: Date;
}): Promise<void> {
  const { recipient, delayMinutes } = params;
  if (!recipient) return;
  const now = params.now ?? new Date();

  try {
    await prisma.dmRecipient.updateMany({
      where: {
        id: recipient.id,
        followReminderDueAt: null,
        followReminderSentAt: null,
      },
      data: { followReminderDueAt: addMinutes(now, delayMinutes) },
    });
  } catch (error) {
    logBookkeepingError("follow reminder schedule", error);
  }
}

/**
 * The link was delivered inside an open conversation: the follow reminder is
 * no longer needed, and the link reminder starts (if it was never sent and the
 * link was not opened, and it would still land inside the window).
 */
export async function markLinkDelivered(params: {
  recipient: RecipientRef | null;
  scheduleLinkReminder: boolean;
  delayMinutes: number;
  now?: Date;
}): Promise<void> {
  const { recipient, scheduleLinkReminder, delayMinutes } = params;
  if (!recipient) return;
  const now = params.now ?? new Date();

  try {
    await prisma.dmRecipient.updateMany({
      where: { id: recipient.id },
      data: { linkSentAt: now, followReminderDueAt: null },
    });

    if (!scheduleLinkReminder) return;
    const dueAt = addMinutes(now, delayMinutes);
    if (!fitsInWindow(recipient.lastInteractionAt, dueAt)) return;

    await prisma.dmRecipient.updateMany({
      where: {
        id: recipient.id,
        linkReminderSentAt: null,
        linkClickedAt: null,
      },
      data: { linkReminderDueAt: dueAt },
    });
  } catch (error) {
    logBookkeepingError("link delivery bookkeeping", error);
  }
}
