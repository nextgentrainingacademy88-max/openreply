/**
 * Marking a recipient as "opened the link" from the redirect route
 * (docs/reminders.md rule 3). Never throws: a tracking failure must not block
 * the redirect.
 */

import { prisma } from "@/lib/db/client";

// Link-preview fetchers hit the URL the moment a DM is delivered. They are
// redirected like anyone else but must never count as the person opening it.
const CRAWLER_PATTERN =
  /facebookexternalhit|meta-external|facebot|facebookcatalog|whatsapp|twitterbot|slackbot|telegrambot|linkedinbot|discordbot|skypeuripreview|bot\b|crawler|spider|preview|headless/i;

// Click tokens are 24 characters of base64url; anything else is junk.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

/** A missing user agent is not a person with a browser either. */
export function isLinkPreviewCrawler(userAgent: string | null | undefined): boolean {
  if (!userAgent || !userAgent.trim()) return true;
  return CRAWLER_PATTERN.test(userAgent);
}

export async function markRecipientClicked(params: {
  token: string | null;
  automationId: string;
  userAgent: string | null;
  method: string;
  now?: Date;
}): Promise<void> {
  const { token, automationId, userAgent, method } = params;
  if (!token || !TOKEN_PATTERN.test(token)) return;
  if (method === "HEAD" || isLinkPreviewCrawler(userAgent)) return;

  try {
    // First click only, and only when the token belongs to this link's
    // campaign: a token from another campaign matches nothing.
    await prisma.dmRecipient.updateMany({
      where: { clickToken: token, automationId, linkClickedAt: null },
      data: {
        linkClickedAt: params.now ?? new Date(),
        linkReminderDueAt: null,
      },
    });
  } catch (error) {
    console.log(
      "[Reminders] Failed to record link open:",
      error instanceof Error ? error.message : error
    );
  }
}
