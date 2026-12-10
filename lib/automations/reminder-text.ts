import { CAMPAIGN_DEFAULTS } from "@/lib/automations/defaults";

/**
 * Wording helpers for the reminder DMs (docs/reminders.md). Pure, so the worker
 * and the dashboard preview render exactly the same text.
 */

type ItemSource = { itemName?: string | null; dmMessage?: string | null };

/** What the person asked for: the campaign's itemName, else read from its DM. */
export function resolveItemName({ itemName, dmMessage }: ItemSource): string {
  const explicit = itemName?.trim();
  if (explicit) return explicit;

  const match = dmMessage?.match(/\bhere[’']s[ \t]+([^\n]+)/i);
  const phrase = match?.[1]
    .split(/\p{Extended_Pictographic}|\{link\}|https?:\/\//iu)[0]
    .replace(/\bI mentioned\b/i, "")
    .trim()
    .replace(/[\s.,:;!-]+$/, "");

  return phrase && phrase.length <= 120 ? phrase : CAMPAIGN_DEFAULTS.itemFallback;
}

export function renderReminderMessage({
  message,
  commenterName,
  itemName,
  dmMessage,
}: ItemSource & { message: string; commenterName?: string | null }): string {
  // Replacer functions, so a "$" in a name or item is never read as a pattern.
  return message
    .replace(/\{username\}/gi, () => commenterName ?? "there")
    .replace(/\{item\}/gi, () => resolveItemName({ itemName, dmMessage }))
    .replace(/\s*\{link\}\s*/gi, " ")
    .trim();
}
