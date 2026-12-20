/**
 * Reminder DM rules that need no database (docs/reminders.md): which reminders
 * are in force for a campaign, create-time defaults, and the 24 hour window.
 * Pure on purpose, so the API, the worker and the tests share one definition.
 */

import { CAMPAIGN_DEFAULTS } from "@/lib/automations/defaults";

type Platform = "INSTAGRAM" | "FACEBOOK" | "YOUTUBE" | "THREADS" | "TIKTOK";

export const REMINDER_DELAY_MIN_MINUTES = 5;
// 23 h, so a reminder never lands after the 24 h messaging window closes.
export const REMINDER_DELAY_MAX_MINUTES = 1380;

// Meta only lets the account message someone for 24 h after their last tap or
// message. Stop 5 minutes early so a slow send cannot cross the line.
const WINDOW_MS = 24 * 60 * 60_000 - 5 * 60_000;

// Facebook exposes no "does this person follow the Page" check, so a follow
// gate only runs on Instagram. On a Page it is ignored.
export function followGateApplies(automation: {
  requireFollow: boolean;
  instagramAccount: { platform: Platform };
}): boolean {
  return automation.requireFollow && automation.instagramAccount.platform === "INSTAGRAM";
}

type ReminderSubject = {
  requireFollow: boolean;
  followReminderEnabled?: boolean | null;
  linkReminderEnabled?: boolean | null;
  instagramAccount: { platform: Platform };
  trackedLinks: readonly unknown[];
};

/**
 * Which reminders are really in force. A stored flag that no longer fits the
 * campaign (link removed, follow gate switched off) counts as off, so stale
 * data can never change the first DM or schedule a reminder.
 */
export function effectiveReminders(automation: ReminderSubject): {
  follow: boolean;
  link: boolean;
  any: boolean;
} {
  const follow =
    Boolean(automation.followReminderEnabled) && followGateApplies(automation);
  const link =
    Boolean(automation.linkReminderEnabled) && automation.trackedLinks.length > 0;
  return { follow, link, any: follow || link };
}

/**
 * Create-time defaults (rule 1): on an Instagram campaign WITH a tracked link
 * the link reminder defaults on, and the follow reminder defaults on when the
 * follow gate is on. An explicit value from the caller wins, except where it
 * cannot work: no tracked link means no link reminder, and the follow reminder
 * needs the follow gate on an Instagram account.
 */
export function resolveReminderDefaults(input: {
  platform: Platform;
  hasLink: boolean;
  requireFollow: boolean;
  followReminderEnabled?: boolean | null;
  linkReminderEnabled?: boolean | null;
}): { followReminderEnabled: boolean; linkReminderEnabled: boolean } {
  const isInstagram = input.platform === "INSTAGRAM";
  const link = input.hasLink
    ? (input.linkReminderEnabled ?? isInstagram)
    : false;
  const follow =
    isInstagram && input.requireFollow
      ? (input.followReminderEnabled ?? input.hasLink)
      : false;
  return { followReminderEnabled: follow, linkReminderEnabled: link };
}

/** Default wording for a reminder that has no message of its own. */
export function reminderMessageFor(
  kind: "follow" | "link",
  stored: string | null | undefined
): string {
  const own = stored?.trim();
  if (own) return own;
  return kind === "follow"
    ? CAMPAIGN_DEFAULTS.followReminderMessage
    : CAMPAIGN_DEFAULTS.linkReminderMessage;
}

/** When the messaging window closes, or null if we never heard from them. */
export function windowClosesAt(lastInteractionAt: Date | null | undefined): Date | null {
  return lastInteractionAt
    ? new Date(lastInteractionAt.getTime() + WINDOW_MS)
    : null;
}

export function isWindowOpen(
  lastInteractionAt: Date | null | undefined,
  now: Date
): boolean {
  const closes = windowClosesAt(lastInteractionAt);
  return closes !== null && now.getTime() < closes.getTime();
}

/** True when a reminder due at `dueAt` would still land inside the window. */
export function fitsInWindow(
  lastInteractionAt: Date | null | undefined,
  dueAt: Date
): boolean {
  const closes = windowClosesAt(lastInteractionAt);
  return closes !== null && dueAt.getTime() < closes.getTime();
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}
