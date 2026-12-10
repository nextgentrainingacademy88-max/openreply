/**
 * Reminder sweep (docs/reminders.md).
 *
 * Scheduling lives in Postgres: a DmRecipient row carries followReminderDueAt /
 * linkReminderDueAt. The worker calls sweepReminders() on its existing poll
 * tick; it reads the rows that are due, re-checks everything against live data
 * and sends. No Redis timers, no extra database timer.
 *
 * The one rule that matters most: nobody is ever messaged twice. The
 * `*ReminderSentAt` column is a claim that is written (conditionally, where it
 * is still null) BEFORE Meta is called, and is never written back to null. Any
 * failure after that point is final: it is recorded, not retried.
 */

import { prisma } from "@/lib/db/client";
import {
  MetaApiError,
  getUserFollowStatus,
  sendDirectMessageWithButton,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { reserveDMSlot } from "@/lib/utils/rate-limiter";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { recordFollowCheck } from "@/lib/followers/attribution";
import { CAMPAIGN_DEFAULTS } from "@/lib/automations/defaults";
import { renderReminderMessage } from "@/lib/automations/reminder-text";
import {
  buildAppendedLinksFallback,
  buildLinkButtons,
  formatError,
  sendLinkButtonDirectMessage,
  sendRevealDirectMessage,
} from "@/lib/queue/dm-send";
import { scheduleFollowUpMessage } from "@/lib/queue/followup";
import {
  addMinutes,
  effectiveReminders,
  fitsInWindow,
  isWindowOpen,
  reminderMessageFor,
} from "@/lib/reminders/policy";
import { markLinkDelivered } from "@/lib/reminders/recipients";

const BATCH_SIZE = 20;
// Hard cap per tick so a backlog drains gradually instead of bursting into Meta.
const MAX_ROWS_PER_SWEEP = 100;
// A reminder held back by one of our own limits is tried again a little later.
const RETRY_DELAY_MINUTES = 10;

export type SweepResult = {
  /** True when another sweep was still running, so this tick did nothing. */
  overlapped: boolean;
  examined: number;
  sent: number;
  deferred: number;
  cleared: number;
  failed: number;
};

type Outcome = "sent" | "deferred" | "cleared" | "failed" | "ignored";

let sweeping = false;

function describe(error: unknown) {
  return formatError(error).slice(0, 500);
}

const dueRowInclude = {
  automation: {
    include: {
      instagramAccount: true,
      trackedLinks: {
        select: { slug: true, label: true, destinationUrl: true },
        orderBy: { createdAt: "asc" as const },
      },
    },
  },
};

async function loadRecipient(id: string) {
  return prisma.dmRecipient.findUnique({
    where: { id },
    include: dueRowInclude,
  });
}

type LoadedRecipient = NonNullable<Awaited<ReturnType<typeof loadRecipient>>>;
type Kind = "follow" | "link";

/** Take a reminder off the schedule for good (never re-read). */
async function clearDue(
  recipient: LoadedRecipient,
  kind: Kind,
  note?: string
): Promise<Outcome> {
  await prisma.dmRecipient.updateMany({
    where: { id: recipient.id },
    data: {
      ...(kind === "follow"
        ? { followReminderDueAt: null }
        : { linkReminderDueAt: null }),
      ...(note ? { reminderError: note } : {}),
    },
  });
  return "cleared";
}

/**
 * One of our own limits (hourly account cap, monthly workspace cap) held the
 * send back BEFORE anything was claimed or sent. Keep the reminder alive and
 * try again shortly, unless that would land after the window closes.
 */
async function deferDue(
  recipient: LoadedRecipient,
  kind: Kind,
  now: Date
): Promise<Outcome> {
  const next = addMinutes(now, RETRY_DELAY_MINUTES);
  if (!fitsInWindow(recipient.lastInteractionAt, next)) {
    return clearDue(recipient, kind);
  }
  await prisma.dmRecipient.updateMany({
    where: { id: recipient.id },
    data:
      kind === "follow"
        ? { followReminderDueAt: next }
        : { linkReminderDueAt: next },
  });
  return "deferred";
}

type Reservation = { workspaceId: string; periodStart: Date | null };

/**
 * Workspace monthly cap, then the account's hourly cap. Returns the
 * reservation to release on failure, "blocked" when a cap says wait, or
 * "error" when the limiter itself broke (leave the row alone).
 */
async function reserveSend(
  recipient: LoadedRecipient
): Promise<Reservation | "blocked" | "error"> {
  const automation = recipient.automation;
  const usage = await reserveWorkspaceDMSend(automation.workspaceId);
  if (!usage.allowed) return "blocked";

  const reservation: Reservation = {
    workspaceId: automation.workspaceId,
    periodStart: usage.periodStart,
  };

  try {
    const rate = await reserveDMSlot(automation.instagramAccount.instagramId, 0);
    if (!rate.allowed) {
      await releaseReservation(reservation);
      return "blocked";
    }
  } catch (error) {
    console.log("[Reminders] Rate limiter unavailable:", describe(error));
    await releaseReservation(reservation);
    return "error";
  }

  return reservation;
}

async function releaseReservation(reservation: Reservation) {
  try {
    await releaseWorkspaceDMReservation(
      reservation.workspaceId,
      reservation.periodStart
    );
  } catch (error) {
    console.log("[Reminders] Failed to release reservation:", describe(error));
  }
}

/**
 * Everything that can go wrong AFTER the claim is final. A refusal from Meta
 * means the DM did not go out, so its reservation is given back; anything else
 * (a timeout) is ambiguous, so the reservation stays and nothing is retried.
 */
async function recordSendFailure(
  recipient: LoadedRecipient,
  error: unknown,
  reservation: Reservation
): Promise<Outcome> {
  const definite = error instanceof MetaApiError;
  if (definite) await releaseReservation(reservation);

  const note = definite
    ? describe(error)
    : `Delivery unknown, not retried: ${describe(error)}`;
  try {
    await prisma.dmRecipient.updateMany({
      where: { id: recipient.id },
      data: { reminderError: note },
    });
  } catch (recordError) {
    console.log("[Reminders] Failed to record error:", describe(recordError));
  }
  console.error(
    `[Reminders] Send failed for recipient ${recipient.id}:`,
    describe(error)
  );
  return "failed";
}

/**
 * The conditional write that claims a reminder. True only when this worker won;
 * a lost claim or a failed query gives the workspace reservation back and sends
 * nothing.
 */
async function claimReminder(
  recipient: LoadedRecipient,
  where: Record<string, null>,
  data: Record<string, Date | null>,
  reservation: Reservation
): Promise<boolean> {
  try {
    const claim = await prisma.dmRecipient.updateMany({
      where: { id: recipient.id, ...where },
      data,
    });
    if (claim.count > 0) return true;
  } catch (error) {
    console.log("[Reminders] Claim failed:", describe(error));
  }
  await releaseReservation(reservation);
  return false;
}

function decryptAccountToken(recipient: LoadedRecipient): string | null {
  const encrypted = recipient.automation.instagramAccount.accessToken;
  if (!encrypted) return null;
  try {
    return decryptToken(encrypted);
  } catch {
    return null;
  }
}

async function processFollowReminder(
  recipient: LoadedRecipient,
  now: Date
): Promise<Outcome> {
  const automation = recipient.automation;
  const plan = effectiveReminders(automation);

  // Rule 5: reload and re-check everything. Anything that fails here is
  // skipped for good and its due date cleared so it is never read again.
  if (recipient.followReminderSentAt) return clearDue(recipient, "follow");
  if (!automation.isActive || !plan.follow) return clearDue(recipient, "follow");
  if (recipient.linkSentAt) return clearDue(recipient, "follow");
  if (!isWindowOpen(recipient.lastInteractionAt, now)) {
    return clearDue(recipient, "follow");
  }

  const accessToken = decryptAccountToken(recipient);
  if (!accessToken) {
    return clearDue(recipient, "follow", "No usable Instagram access token");
  }

  const follows = await getUserFollowStatus(accessToken, recipient.userId);
  await recordFollowCheck({
    workspaceId: automation.workspaceId,
    automationId: automation.id,
    instagramUserId: recipient.userId,
    follows,
  });
  if (follows === null) {
    return clearDue(recipient, "follow", "Follow status unknown, reminder skipped");
  }

  const reservation = await reserveSend(recipient);
  if (reservation === "error") return "ignored";
  if (reservation === "blocked") return deferDue(recipient, "follow", now);

  // Claim before sending. A second worker or a retry loses here and sends
  // nothing. The claim also re-asserts rule 5: reservations and the follow check
  // above took time, and a tap in that gap may already have sent the link.
  const claimed = await claimReminder(
    recipient,
    { followReminderSentAt: null, linkSentAt: null },
    { followReminderSentAt: new Date(), followReminderDueAt: null },
    reservation
  );
  if (!claimed) return "ignored";

  const { instagramId, platform } = automation.instagramAccount;

  try {
    if (follows === false) {
      await sendDirectMessageWithButton(
        accessToken,
        instagramId,
        recipient.userId,
        renderReminderMessage({
          message: reminderMessageFor("follow", automation.followReminderMessage),
          commenterName: recipient.commenterName,
          itemName: automation.itemName,
          dmMessage: automation.dmMessage,
        }),
        automation.followPromptButtonLabel ||
          CAMPAIGN_DEFAULTS.followPromptButtonLabel,
        `followcheck:${automation.id}`,
        platform
      );
      return "sent";
    }

    // They followed but never came back to tap: send the link itself.
    await sendRevealDirectMessage(
      accessToken,
      automation,
      recipient.userId,
      recipient.commenterName,
      "follow reminder",
      { clickToken: recipient.clickToken, strictFallback: true }
    );
  } catch (error) {
    return recordSendFailure(recipient, error, reservation);
  }

  // The link is out. From here on nothing may fail the sweep or re-send.
  await markLinkDelivered({
    recipient,
    scheduleLinkReminder: plan.link,
    delayMinutes: automation.linkReminderDelayMinutes,
    now: new Date(),
  });
  try {
    await scheduleFollowUpMessage(
      automation,
      recipient.userId,
      recipient.commenterName
    );
  } catch (error) {
    console.log("[Reminders] Follow-up scheduling failed:", describe(error));
  }
  return "sent";
}

async function processLinkReminder(
  recipient: LoadedRecipient,
  now: Date
): Promise<Outcome> {
  const automation = recipient.automation;
  const plan = effectiveReminders(automation);

  if (recipient.linkReminderSentAt) return clearDue(recipient, "link");
  if (!automation.isActive || !plan.link) return clearDue(recipient, "link");
  if (recipient.linkClickedAt) return clearDue(recipient, "link");
  if (!isWindowOpen(recipient.lastInteractionAt, now)) {
    return clearDue(recipient, "link");
  }

  const accessToken = decryptAccountToken(recipient);
  if (!accessToken) {
    return clearDue(recipient, "link", "No usable Instagram access token");
  }

  const reservation = await reserveSend(recipient);
  if (reservation === "error") return "ignored";
  if (reservation === "blocked") return deferDue(recipient, "link", now);

  // Same claim, re-asserting that the link was not opened while we were busy.
  const claimed = await claimReminder(
    recipient,
    { linkReminderSentAt: null, linkClickedAt: null },
    { linkReminderSentAt: new Date(), linkReminderDueAt: null },
    reservation
  );
  if (!claimed) return "ignored";

  const bodyText = renderReminderMessage({
    message: reminderMessageFor("link", automation.linkReminderMessage),
    commenterName: recipient.commenterName,
    itemName: automation.itemName,
    dmMessage: automation.dmMessage,
  });

  try {
    await sendLinkButtonDirectMessage({
      accessToken,
      instagramAccountId: automation.instagramAccount.instagramId,
      userId: recipient.userId,
      platform: automation.instagramAccount.platform,
      bodyText,
      buttons: buildLinkButtons(
        automation.trackedLinks,
        automation.linkButtonLabel,
        recipient.clickToken
      ),
      fallbackText: buildAppendedLinksFallback(
        bodyText,
        automation.trackedLinks,
        recipient.clickToken
      ),
      context: "link reminder",
      strictFallback: true,
    });
  } catch (error) {
    return recordSendFailure(recipient, error, reservation);
  }
  return "sent";
}

async function processDueRow(id: string, now: Date): Promise<Outcome> {
  const recipient = await loadRecipient(id);
  if (!recipient) return "ignored";

  const followDue =
    recipient.followReminderDueAt !== null && recipient.followReminderDueAt <= now;
  const linkDue =
    recipient.linkReminderDueAt !== null && recipient.linkReminderDueAt <= now;

  // One reminder per row per tick; the other (if also due) waits for the next.
  if (followDue) return processFollowReminder(recipient, now);
  if (linkDue) return processLinkReminder(recipient, now);
  return "ignored";
}

/**
 * Send every reminder that is due. Safe to call from several places: a second
 * call while one is running returns immediately.
 */
export async function sweepReminders(now: Date = new Date()): Promise<SweepResult> {
  const result: SweepResult = {
    overlapped: false,
    examined: 0,
    sent: 0,
    deferred: 0,
    cleared: 0,
    failed: 0,
  };

  if (sweeping) {
    result.overlapped = true;
    return result;
  }
  sweeping = true;

  try {
    const seen = new Set<string>();

    while (seen.size < MAX_ROWS_PER_SWEEP) {
      const rows = await prisma.dmRecipient.findMany({
        where: {
          id: { notIn: [...seen] },
          OR: [
            { followReminderDueAt: { lte: now } },
            { linkReminderDueAt: { lte: now } },
          ],
        },
        select: { id: true },
        orderBy: { updatedAt: "asc" },
        take: BATCH_SIZE,
      });
      const fresh = rows.filter((row) => !seen.has(row.id));
      if (fresh.length === 0) break;

      for (const row of fresh) {
        seen.add(row.id);
        result.examined += 1;
        try {
          const outcome = await processDueRow(row.id, now);
          if (outcome === "sent") result.sent += 1;
          if (outcome === "deferred") result.deferred += 1;
          if (outcome === "cleared") result.cleared += 1;
          if (outcome === "failed") result.failed += 1;
        } catch (error) {
          // One bad row never stops the others.
          result.failed += 1;
          console.error(
            `[Reminders] Row ${row.id} failed:`,
            describe(error)
          );
        }
      }
    }
  } finally {
    sweeping = false;
  }

  return result;
}
