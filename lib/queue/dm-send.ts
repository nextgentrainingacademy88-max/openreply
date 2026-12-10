/**
 * Shared DM send helpers.
 *
 * A leaf module: it imports only the Meta client and pure helpers, so both the
 * queue worker (lib/queue/dm-worker.ts) and the reminder sweep
 * (lib/reminders/) can use the exact same send, button and fallback code
 * without importing each other.
 */

import {
  MetaApiError,
  RateLimitError,
  TokenExpiredError,
  sendDirectMessage,
  sendDirectMessageWithLinkButton,
  type AccountPlatform,
} from "@/lib/meta/client";
import { CAMPAIGN_DEFAULTS } from "@/lib/automations/defaults";
import {
  buildTrackedUrl,
  renderMessageWithTracking,
  renderMessageWithoutLink,
} from "@/lib/tracking/message";

export function formatError(error: unknown): string {
  if (error instanceof MetaApiError) {
    return `Meta API Error ${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Unknown error";
}

// Meta rejections that a plain-text retry cannot fix: the send was refused for
// the conversation, not for the button template. Retrying as text just burns
// the attempt and — worse — overwrites the real error with a misleading one
// ("invalid for a private reply", because the first attempt already used up the
// comment's single allowed private reply).
const NON_TEMPLATE_REJECTIONS = [
  /outside of allowed window/i,
  /invalid for a private reply/i,
  /requested user cannot be found/i,
];

export function isTemplateRejection(error: unknown): boolean {
  if (error instanceof TokenExpiredError || error instanceof RateLimitError) {
    return false;
  }
  const message = error instanceof Error ? error.message : "";
  return !NON_TEMPLATE_REJECTIONS.some((pattern) => pattern.test(message));
}

export type WorkerTrackedLink = {
  slug: string;
  label: string | null;
  destinationUrl: string;
};

/**
 * Build the tappable link buttons for a DM. The first link uses the campaign's
 * `linkButtonLabel`; each additional link uses its own stored `label`. Capped at
 * Meta's 3-button limit for a button template. `clickToken` ties the opens to
 * one person (docs/reminders.md); without it the plain tracked URL is used.
 */
export function buildLinkButtons(
  trackedLinks: WorkerTrackedLink[],
  primaryLabel: string | null,
  clickToken?: string | null
): { title: string; url: string }[] {
  return trackedLinks.slice(0, 3).map((link, index) => ({
    url: buildTrackedUrl(link.slug, undefined, clickToken),
    title:
      (index === 0 ? primaryLabel : link.label) ||
      link.label ||
      CAMPAIGN_DEFAULTS.secondaryButtonLabel,
  }));
}

/**
 * Fallback text when Meta rejects the button template: render the primary link
 * inline, then append any extra tracked URLs on their own lines so no link is
 * lost.
 */
export function buildInlineLinkFallback(
  message: string,
  commenterName: string | null | undefined,
  trackedLinks: WorkerTrackedLink[],
  bodyText: string,
  clickToken?: string | null
): string {
  const base =
    renderMessageWithTracking({
      message,
      commenterName,
      trackedLinks,
      clickToken,
    }) || bodyText;
  const extraUrls = trackedLinks
    .slice(1)
    .map((link) => buildTrackedUrl(link.slug, undefined, clickToken));
  return extraUrls.length > 0 ? `${base}\n${extraUrls.join("\n")}` : base;
}

/**
 * Plain-text fallback for a message that has no {link} placeholder (the
 * reminders): the text, then EVERY tracked URL on its own line.
 */
export function buildAppendedLinksFallback(
  bodyText: string,
  trackedLinks: WorkerTrackedLink[],
  clickToken?: string | null
): string {
  const urls = trackedLinks
    .slice(0, 3)
    .map((link) => buildTrackedUrl(link.slug, undefined, clickToken));
  return urls.length > 0 ? `${bodyText}\n${urls.join("\n")}` : bodyText;
}

export type RevealAutomation = {
  dmMessage: string;
  linkButtonLabel: string | null;
  trackedLinks: WorkerTrackedLink[];
  instagramAccount: { instagramId: string; platform: AccountPlatform };
};

// Facebook exposes no "does this person follow/like the Page" check, so a
// follow gate can only run on Instagram. On a Page it is ignored.
export { followGateApplies } from "@/lib/reminders/policy";

export type LinkDmOptions = {
  /** Per-person token added to every link in the DM. */
  clickToken?: string | null;
  /**
   * Only fall back to plain text when Meta itself rejected the button template.
   * A timeout or network error is ambiguous (the button message may already be
   * delivered), so a text retry could send the person a second DM. The
   * reminder paths set this; the original comment paths keep their behaviour.
   */
  strictFallback?: boolean;
};

/**
 * Send a text + link buttons DM, falling back to plain text when Meta rejects
 * the button template. Shared by the reveal DM and the link reminder.
 */
export async function sendLinkButtonDirectMessage(params: {
  accessToken: string;
  instagramAccountId: string;
  userId: string;
  platform: AccountPlatform;
  bodyText: string;
  buttons: { title: string; url: string }[];
  fallbackText: string;
  context: string;
  strictFallback?: boolean;
}): Promise<void> {
  const {
    accessToken,
    instagramAccountId,
    userId,
    platform,
    bodyText,
    buttons,
    fallbackText,
    context,
    strictFallback,
  } = params;

  try {
    await sendDirectMessageWithLinkButton(
      accessToken,
      instagramAccountId,
      userId,
      bodyText,
      buttons,
      platform
    );
  } catch (buttonError) {
    // A closed messaging window rejects the text retry too, so don't let it
    // overwrite the original error with a misleading one.
    if (!isTemplateRejection(buttonError)) throw buttonError;
    if (strictFallback && !(buttonError instanceof MetaApiError)) {
      throw buttonError;
    }

    console.log(
      `[DM Worker] Button template rejected in ${context}, falling back to inline link:`,
      formatError(buttonError)
    );
    try {
      await sendDirectMessage(
        accessToken,
        instagramAccountId,
        userId,
        fallbackText,
        platform
      );
    } catch {
      throw buttonError;
    }
  }
}

/**
 * Deliver a campaign's reveal message as a direct message. Shared by the
 * button-tap (postback) path and the DM keyword-trigger path — both already
 * have an open conversation with the user, so neither uses a private reply.
 */
export async function sendRevealDirectMessage(
  accessToken: string,
  automation: RevealAutomation,
  userId: string,
  commenterName: string | null,
  context: string,
  options: LinkDmOptions = {}
): Promise<void> {
  const { platform } = automation.instagramAccount;
  const { clickToken, strictFallback } = options;

  if (automation.trackedLinks.length === 0) {
    await sendDirectMessage(
      accessToken,
      automation.instagramAccount.instagramId,
      userId,
      renderMessageWithTracking({
        message: automation.dmMessage,
        commenterName,
        trackedLinks: automation.trackedLinks,
        clickToken,
      }),
      platform
    );
    return;
  }

  // Try button template first; if Meta rejects it, fall back to inline links.
  const bodyText =
    renderMessageWithoutLink({
      message: automation.dmMessage,
      commenterName,
    }) || CAMPAIGN_DEFAULTS.linkIntro;
  const buttons = buildLinkButtons(
    automation.trackedLinks,
    automation.linkButtonLabel,
    clickToken
  );

  await sendLinkButtonDirectMessage({
    accessToken,
    instagramAccountId: automation.instagramAccount.instagramId,
    userId,
    platform,
    bodyText,
    buttons,
    fallbackText: buildInlineLinkFallback(
      automation.dmMessage,
      commenterName,
      automation.trackedLinks,
      bodyText,
      clickToken
    ),
    context,
    strictFallback,
  });
}
