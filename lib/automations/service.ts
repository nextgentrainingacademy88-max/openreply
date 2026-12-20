import { CAMPAIGN_DEFAULTS } from "@/lib/automations/defaults";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { calculateCtr, normalizeTopKeywords } from "@/lib/tracking/analytics";
import { buildTrackedUrl } from "@/lib/tracking/message";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import { buildReportUrl, generateReportShareSlug } from "@/lib/reports/share";
import { isSocialPlatform, SOCIAL_REPLY_MAX_CHARS } from "@/lib/social/types";
import {
  REMINDER_DELAY_MAX_MINUTES,
  REMINDER_DELAY_MIN_MINUTES,
  resolveReminderDefaults,
} from "@/lib/reminders/policy";

// Reminder DMs (docs/reminders.md). The two flags are optional with NO schema
// default: callers that know nothing about them (Postiz) get the platform and
// campaign based defaults in createCampaign.
const reminderFields = {
  followReminderEnabled: z.boolean().optional(),
  followReminderMessage: z.string().max(1000).optional().nullable(),
  followReminderDelayMinutes: z
    .number()
    .int()
    .min(REMINDER_DELAY_MIN_MINUTES)
    .max(REMINDER_DELAY_MAX_MINUTES)
    .optional(),
  linkReminderEnabled: z.boolean().optional(),
  linkReminderMessage: z.string().max(1000).optional().nullable(),
  linkReminderDelayMinutes: z
    .number()
    .int()
    .min(REMINDER_DELAY_MIN_MINUTES)
    .max(REMINDER_DELAY_MAX_MINUTES)
    .optional(),
  // What the person asked for; fills {item} in the reminder wording.
  itemName: z.string().max(120).optional().nullable(),
};

/**
 * Campaign create/update/list, shared by the dashboard API
 * (app/api/automations) and the agent API (app/api/agent/campaigns) so both
 * apply exactly the same validation and side effects.
 */

export type ServiceFailure = {
  ok: false;
  status: number;
  error: string;
  details?: unknown;
};

function fail(status: number, error: string, details?: unknown): ServiceFailure {
  return { ok: false, status, error, details };
}

function invalidInput(error: z.ZodError) {
  return fail(400, "Invalid input", error.flatten());
}

export const createAutomationSchema = z
  .object({
    name: z.string().min(1).max(100),
    goal: z.string().min(1).max(120).optional().nullable(),
    instagramAccountId: z.string().min(1).optional().nullable(),
    postId: z.string().min(1).optional().nullable(),
    postUrl: z.string().url().optional().nullable(),
    pendingNextReel: z.boolean().optional().default(false),
    matchAnyPost: z.boolean().optional().default(false),
    keywords: z.array(z.string().min(1).max(50)).max(10).optional().default([]),
    matchAnyWord: z.boolean().optional().default(false),
    dmTriggerEnabled: z.boolean().optional().default(false),
    // Optional for YouTube / Threads / TikTok, which have no DM (checked in createCampaign).
    dmMessage: z.string().max(1000).optional().default(""),
    openingDmEnabled: z.boolean().optional().default(false),
    openingDmMessage: z.string().max(1000).optional().nullable(),
    openingDmButtonLabel: z.string().max(64).optional().nullable(),
    linkButtonLabel: z.string().max(20).optional().nullable(),
    requireFollow: z.boolean().optional().default(false),
    followPromptMessage: z.string().max(1000).optional().nullable(),
    followPromptButtonLabel: z.string().max(20).optional().nullable(),
    followUpEnabled: z.boolean().optional().default(false),
    followUpMessage: z.string().max(1000).optional().nullable(),
    // Minutes to wait before the follow-up. Capped at 24h so it stays inside
    // Instagram's messaging window.
    followUpDelayMinutes: z.number().int().min(0).max(1440).optional().default(0),
    // Edison (2026-11-15): every campaign likes and publicly replies to the comment unless told otherwise.
    publicReplyEnabled: z.boolean().optional().default(true),
    publicReplyMessage: z.string().max(1000).optional().nullable(),
    publicReplyMessages: z
      .array(z.string().max(1000))
      .max(10)
      .optional()
      .default([]),
    likeComment: z.boolean().optional().default(true),
    // Empty string means "no tracked link"; a URL sets one.
    trackedDestinationUrl: z
      .union([z.string().url(), z.literal("")])
      .optional()
      .nullable(),
    // Optional second tracked link, rendered as a second DM button.
    secondaryDestinationUrl: z
      .union([z.string().url(), z.literal("")])
      .optional()
      .nullable(),
    secondaryButtonLabel: z.string().max(20).optional().nullable(),
    isActive: z.boolean().optional().default(true),
    wholeWordMatch: z.boolean().optional().default(true),
    ...reminderFields,
  })
  // A campaign must target a specific post, any post, or the next reel.
  .refine(
    (d) => d.matchAnyPost || d.pendingNextReel || Boolean(d.postId),
    { message: "Choose which post(s) trigger the campaign", path: ["postId"] }
  )
  // And it must match either specific words or any word.
  .refine((d) => d.matchAnyWord || d.keywords.length >= 1, {
    message: "Add at least one keyword, or match any word",
    path: ["keywords"],
  })
  // An opening DM needs both a message and a button label.
  .refine(
    (d) =>
      !d.openingDmEnabled ||
      (Boolean(d.openingDmMessage?.trim()) &&
        Boolean(d.openingDmButtonLabel?.trim())),
    { message: "Opening DM needs a message and a button label", path: ["openingDmMessage"] }
  );

export const updateAutomationSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  goal: z.string().min(1).max(120).optional().nullable(),
  postId: z.string().min(1).optional().nullable(),
  postUrl: z.string().url().optional().nullable(),
  pendingNextReel: z.boolean().optional(),
  matchAnyPost: z.boolean().optional(),
  keywords: z.array(z.string().min(1).max(50)).max(10).optional(),
  matchAnyWord: z.boolean().optional(),
  dmTriggerEnabled: z.boolean().optional(),
  dmMessage: z.string().min(1).max(1000).optional(),
  openingDmEnabled: z.boolean().optional(),
  openingDmMessage: z.string().max(1000).optional().nullable(),
  openingDmButtonLabel: z.string().max(64).optional().nullable(),
  linkButtonLabel: z.string().max(20).optional().nullable(),
  requireFollow: z.boolean().optional(),
  followPromptMessage: z.string().max(1000).optional().nullable(),
  followPromptButtonLabel: z.string().max(20).optional().nullable(),
  followUpEnabled: z.boolean().optional(),
  followUpMessage: z.string().max(1000).optional().nullable(),
  followUpDelayMinutes: z.number().int().min(0).max(1440).optional(),
  publicReplyEnabled: z.boolean().optional(),
  publicReplyMessage: z.string().max(1000).optional().nullable(),
  publicReplyMessages: z.array(z.string().max(1000)).max(10).optional(),
  likeComment: z.boolean().optional(),
  isActive: z.boolean().optional(),
  wholeWordMatch: z.boolean().optional(),
  reportShareEnabled: z.boolean().optional(),
  // Empty string clears the tracked link; a URL updates/creates it; undefined
  // leaves it unchanged.
  trackedDestinationUrl: z
    .union([z.string().url(), z.literal("")])
    .optional()
    .nullable(),
  // Same semantics for the optional second tracked link / DM button.
  secondaryDestinationUrl: z
    .union([z.string().url(), z.literal("")])
    .optional()
    .nullable(),
  secondaryButtonLabel: z.string().max(20).optional().nullable(),
  ...reminderFields,
});

export type ReminderAnalytics = {
  /** People sent the follow reminder (or, if they followed meanwhile, the link). */
  followSent: number;
  linkSent: number;
  /** People who opened the link at all. */
  opened: number;
  /** People whose first open came after the link reminder went out. */
  openedAfterReminder: number;
};

function emptyReminderAnalytics(): ReminderAnalytics {
  return { followSent: 0, linkSent: 0, opened: 0, openedAfterReminder: 0 };
}

/**
 * Every campaign in the workspace, with its tracked links, share-report URL
 * and send/click/new-follower analytics.
 */
export async function listCampaigns(
  workspaceId: string,
  instagramAccountId?: string | null
) {
  const accountFilter =
    instagramAccountId && instagramAccountId !== "all"
      ? { instagramAccountId }
      : {};

  const automations = await prisma.automation.findMany({
    where: { workspaceId, ...accountFilter },
    include: {
      instagramAccount: {
        select: { username: true, instagramId: true },
      },
      _count: {
        select: { dmLogs: true },
      },
      trackedLinks: {
        select: {
          id: true,
          slug: true,
          label: true,
          destinationUrl: true,
          _count: { select: { clicks: true } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  const automationsWithReports = await Promise.all(
    automations.map(async (automation) => {
      if (automation.reportShareSlug) return automation;

      const updated = await prisma.automation.update({
        where: { id: automation.id },
        data: { reportShareSlug: generateReportShareSlug() },
        select: { reportShareSlug: true },
      });

      return {
        ...automation,
        reportShareSlug: updated.reportShareSlug,
      };
    })
  );

  const [
    statusCounts,
    clickCounts,
    keywordCounts,
    followCounts,
    reminderCounts,
    reminderOpens,
  ] = await Promise.all([
    prisma.dmLog.groupBy({
      by: ["automationId", "status"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    prisma.linkClick.groupBy({
      by: ["automationId"],
      where: { workspaceId },
      _count: { _all: true },
    }),
    prisma.dmLog.groupBy({
      by: ["automationId", "matchedKeyword"],
      where: { workspaceId, matchedKeyword: { not: null } },
      _count: { _all: true },
    }),
    prisma.campaignFollow.groupBy({
      by: ["automationId"],
      where: { workspaceId, followedAt: { not: null } },
      _count: { _all: true },
    }),
    // Non-null counts per column: how many people were sent each reminder, and
    // how many opened the link at all.
    prisma.dmRecipient.groupBy({
      by: ["automationId"],
      where: { workspaceId },
      _count: {
        followReminderSentAt: true,
        linkReminderSentAt: true,
        linkClickedAt: true,
      },
    }),
    // Opens that came after the link reminder went out (needs both dates).
    prisma.dmRecipient.findMany({
      where: {
        workspaceId,
        linkReminderSentAt: { not: null },
        linkClickedAt: { not: null },
      },
      select: {
        automationId: true,
        linkReminderSentAt: true,
        linkClickedAt: true,
      },
    }),
  ]);

  const analytics = new Map<
    string,
    {
      sent: number;
      skipped: number;
      failed: number;
      clicks: number;
      newFollowers: number;
      topKeywords: { keyword: string; count: number }[];
      reminders: ReminderAnalytics;
    }
  >();

  for (const automation of automationsWithReports) {
    analytics.set(automation.id, {
      sent: 0,
      skipped: 0,
      failed: 0,
      clicks: 0,
      newFollowers: 0,
      topKeywords: [],
      reminders: emptyReminderAnalytics(),
    });
  }

  for (const row of reminderCounts) {
    const item = analytics.get(row.automationId);
    if (!item) continue;
    item.reminders.followSent = row._count.followReminderSentAt;
    item.reminders.linkSent = row._count.linkReminderSentAt;
    item.reminders.opened = row._count.linkClickedAt;
  }

  for (const row of reminderOpens) {
    const item = analytics.get(row.automationId);
    if (!item || !row.linkReminderSentAt || !row.linkClickedAt) continue;
    if (row.linkClickedAt > row.linkReminderSentAt) {
      item.reminders.openedAfterReminder += 1;
    }
  }

  for (const row of statusCounts) {
    const item = analytics.get(row.automationId);
    if (!item) continue;
    const count = row._count._all;
    if (row.status === "SENT") item.sent += count;
    if (row.status === "FAILED") item.failed += count;
    if (row.status.startsWith("SKIPPED_")) item.skipped += count;
  }

  for (const row of clickCounts) {
    const item = analytics.get(row.automationId);
    if (item) item.clicks = row._count._all;
  }

  for (const row of followCounts) {
    const item = analytics.get(row.automationId);
    if (item) item.newFollowers = row._count._all;
  }

  for (const automation of automationsWithReports) {
    const item = analytics.get(automation.id);
    if (!item) continue;
    item.topKeywords = normalizeTopKeywords(
      keywordCounts
        .filter((row) => row.automationId === automation.id)
        .map((row) => ({
          matchedKeyword: row.matchedKeyword,
          _count: row._count._all,
        })),
      3
    );
  }

  return automationsWithReports.map((automation) => {
    const item = analytics.get(automation.id) ?? {
      sent: 0,
      skipped: 0,
      failed: 0,
      clicks: 0,
      newFollowers: 0,
      topKeywords: [],
      reminders: emptyReminderAnalytics(),
    };

    return {
      ...automation,
      trackedLinks: automation.trackedLinks.map((link) => ({
        ...link,
        trackedUrl: buildTrackedUrl(link.slug),
      })),
      reportUrl: automation.reportShareSlug
        ? buildReportUrl(automation.reportShareSlug)
        : null,
      analytics: {
        ...item,
        ctr: calculateCtr(item.clicks, item.sent),
      },
    };
  });
}

export type CreateCampaignOptions = {
  /** Store the campaign switched off, whatever the input says. */
  forceDraft?: boolean;
};

/**
 * Reply lines for a public-reply-only platform: at least one, and short enough
 * for the platform once the tracked link (about 60 characters) is filled in.
 */
function checkSocialReplyLines(platform: string, lines: string[]): string | null {
  const clean = lines.map((l) => l.trim()).filter(Boolean);
  if (clean.length === 0) {
    return `${platform} has no DM: add publicReplyMessages with the offer (use {link} for the tracked link).`;
  }
  const max = SOCIAL_REPLY_MAX_CHARS[platform as keyof typeof SOCIAL_REPLY_MAX_CHARS];
  const tooLong = clean.find((l) => [...l.replace(/\{link\}/gi, "x".repeat(60))].length > max);
  return tooLong ? `${platform} replies must stay under ${max} characters with the link: "${tooLong.slice(0, 40)}..."` : null;
}

export async function createCampaign(
  workspaceId: string,
  body: unknown,
  options: CreateCampaignOptions = {}
) {
  const parsed = createAutomationSchema.safeParse(body);
  if (!parsed.success) return invalidInput(parsed.error);

  const requestedInstagramAccountId =
    parsed.data.instagramAccountId && parsed.data.instagramAccountId !== "all"
      ? parsed.data.instagramAccountId
      : null;

  const [workspace, instagramAccount] = await Promise.all([
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    }),
    requestedInstagramAccountId
      ? prisma.instagramAccount.findFirst({
          where: { id: requestedInstagramAccountId, workspaceId },
        })
      : prisma.instagramAccount.findFirst({
          where: { workspaceId },
          // Instagram first: a Facebook Page is only used when asked for by id.
          orderBy: [{ platform: "asc" }, { connectedAt: "desc" }],
        }),
  ]);

  if (!workspace) {
    return fail(404, "Workspace not found");
  }

  if (!instagramAccount) {
    return fail(400, "Connect Instagram before creating campaigns");
  }

  // Facebook Pages publish no "new reel" signal and expose no follow check.
  const isFacebookPage = instagramAccount.platform === "FACEBOOK";
  if (isFacebookPage && parsed.data.pendingNextReel) {
    return fail(
      400,
      "Next-post campaigns are Instagram only. For a Facebook Page, pick a post or any post."
    );
  }
  // YouTube / Threads / TikTok (docs/social-replies.md): no DM, no follow
  // check, no reminders, no inbox trigger. The public reply IS the campaign.
  const isPublicReplyOnly = isSocialPlatform(instagramAccount.platform);
  if (isPublicReplyOnly && parsed.data.pendingNextReel) {
    return fail(
      400,
      `Next-post campaigns are Instagram only. For ${instagramAccount.platform}, pick a post or any post.`
    );
  }
  if (isPublicReplyOnly && parsed.data.publicReplyEnabled === false) {
    return fail(
      400,
      `${instagramAccount.platform} has no DM, so its campaigns must reply publicly. Leave publicReplyEnabled on.`
    );
  }
  if (!isPublicReplyOnly && !parsed.data.dmMessage) {
    return fail(400, "dmMessage is required for Instagram and Facebook campaigns");
  }
  if (isPublicReplyOnly) {
    // The public reply is the whole campaign here, and the default lines
    // ("Check your DMs") would be false on a platform with no DM.
    const lineError = checkSocialReplyLines(
      instagramAccount.platform,
      parsed.data.publicReplyMessages.length > 0
        ? parsed.data.publicReplyMessages
        : parsed.data.publicReplyMessage
          ? [parsed.data.publicReplyMessage]
          : []
    );
    if (lineError) return fail(400, lineError);
  }
  const requireFollow =
    parsed.data.requireFollow && !isFacebookPage && !isPublicReplyOnly;

  const { trackedDestinationUrl, secondaryDestinationUrl, secondaryButtonLabel } =
    parsed.data;

  // The primary link's button title comes from `linkButtonLabel`; the second
  // link stores its own button title in the tracked link's `label` field.
  const linkCreates: {
    workspaceId: string;
    slug: string;
    label: string;
    destinationUrl: string;
  }[] = [];
  if (trackedDestinationUrl) {
    linkCreates.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: "Primary campaign link",
      destinationUrl: trackedDestinationUrl,
    });
  }
  if (secondaryDestinationUrl) {
    linkCreates.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: secondaryButtonLabel?.trim() || "Open link",
      destinationUrl: secondaryDestinationUrl,
    });
  }

  const { pendingNextReel, matchAnyPost, matchAnyWord, openingDmEnabled } =
    parsed.data;
  // Reminder defaults depend on the platform, the follow gate and whether the
  // campaign has a tracked link, and an explicit value from the caller wins.
  const reminders = isPublicReplyOnly
    ? { followReminderEnabled: false, linkReminderEnabled: false }
    : resolveReminderDefaults({
    platform: instagramAccount.platform,
    hasLink: linkCreates.length > 0,
    requireFollow,
    followReminderEnabled: parsed.data.followReminderEnabled,
    linkReminderEnabled: parsed.data.linkReminderEnabled,
  });
  // A post is only stored for the "specific post" trigger.
  const isSpecificPost = !pendingNextReel && !matchAnyPost;
  const publicReplyList = (
    parsed.data.publicReplyMessages.length > 0
      ? parsed.data.publicReplyMessages
      : parsed.data.publicReplyMessage
        ? [parsed.data.publicReplyMessage]
        : []
  )
    .map((m) => m.trim())
    .filter(Boolean);
  // Public replies on but no wording given: use the default lines so a reply still goes out.
  if (parsed.data.publicReplyEnabled && publicReplyList.length === 0) {
    publicReplyList.push(...CAMPAIGN_DEFAULTS.publicReplyMessages);
  }

  const automation = await prisma.automation.create({
    data: {
      name: parsed.data.name,
      goal: parsed.data.goal,
      // A next-reel campaign has no post yet; the cron binds it once a reel is posted.
      postId: isSpecificPost ? parsed.data.postId : null,
      postUrl: isSpecificPost ? parsed.data.postUrl : null,
      pendingNextReel,
      matchAnyPost,
      keywords: matchAnyWord ? [] : parsed.data.keywords,
      matchAnyWord,
      dmTriggerEnabled: isPublicReplyOnly ? false : parsed.data.dmTriggerEnabled,
      dmMessage: isPublicReplyOnly
        ? parsed.data.dmMessage.trim() || "(public reply only)"
        : parsed.data.dmMessage,
      openingDmEnabled: openingDmEnabled && !isPublicReplyOnly,
      openingDmMessage: openingDmEnabled
        ? parsed.data.openingDmMessage || null
        : null,
      openingDmButtonLabel: openingDmEnabled
        ? parsed.data.openingDmButtonLabel || null
        : null,
      linkButtonLabel: parsed.data.linkButtonLabel || null,
      requireFollow,
      followPromptMessage: requireFollow
        ? parsed.data.followPromptMessage || null
        : null,
      followPromptButtonLabel: requireFollow
        ? parsed.data.followPromptButtonLabel || null
        : null,
      followUpEnabled: parsed.data.followUpEnabled && !isPublicReplyOnly,
      followUpMessage: parsed.data.followUpEnabled
        ? parsed.data.followUpMessage || null
        : null,
      followUpDelayMinutes: parsed.data.followUpEnabled
        ? parsed.data.followUpDelayMinutes
        : 0,
      publicReplyEnabled: parsed.data.publicReplyEnabled,
      publicReplyMessages: parsed.data.publicReplyEnabled
        ? publicReplyList
        : [],
      publicReplyMessage: parsed.data.publicReplyEnabled
        ? publicReplyList[0] ?? parsed.data.publicReplyMessage ?? null
        : null,
      likeComment: parsed.data.likeComment,
      isActive: options.forceDraft ? false : parsed.data.isActive,
      wholeWordMatch: parsed.data.wholeWordMatch,
      followReminderEnabled: reminders.followReminderEnabled,
      followReminderMessage: reminders.followReminderEnabled
        ? parsed.data.followReminderMessage?.trim() || null
        : null,
      ...(parsed.data.followReminderDelayMinutes !== undefined
        ? { followReminderDelayMinutes: parsed.data.followReminderDelayMinutes }
        : {}),
      linkReminderEnabled: reminders.linkReminderEnabled,
      linkReminderMessage: reminders.linkReminderEnabled
        ? parsed.data.linkReminderMessage?.trim() || null
        : null,
      ...(parsed.data.linkReminderDelayMinutes !== undefined
        ? { linkReminderDelayMinutes: parsed.data.linkReminderDelayMinutes }
        : {}),
      itemName: parsed.data.itemName?.trim() || null,
      workspaceId,
      instagramAccountId: instagramAccount.id,
      reportShareSlug: generateReportShareSlug(),
      ...(linkCreates.length > 0
        ? { trackedLinks: { create: linkCreates } }
        : {}),
    },
    include: {
      trackedLinks: true,
    },
  });

  return { ok: true, status: 201, data: automation } as const;
}

export async function updateCampaign(
  workspaceId: string,
  automationId: string,
  body: unknown
) {
  const parsed = updateAutomationSchema.safeParse(body);
  if (!parsed.success) return invalidInput(parsed.error);

  const existing = await prisma.automation.findFirst({
    where: { id: automationId, workspaceId },
    include: { instagramAccount: { select: { platform: true } } },
  });

  if (!existing) {
    return fail(404, "Campaign not found");
  }

  // YouTube / Threads / TikTok (docs/social-replies.md): same rules as at create.
  if (isSocialPlatform(existing.instagramAccount.platform)) {
    const platform = existing.instagramAccount.platform;
    if (parsed.data.pendingNextReel === true) {
      return fail(400, `Next-post campaigns are Instagram only. For ${platform}, pick a post or any post.`);
    }
    if (parsed.data.publicReplyEnabled === false) {
      return fail(400, `${platform} has no DM, so its campaigns must reply publicly.`);
    }
    if (parsed.data.publicReplyMessages !== undefined || parsed.data.publicReplyMessage !== undefined) {
      const lines =
        parsed.data.publicReplyMessages && parsed.data.publicReplyMessages.length > 0
          ? parsed.data.publicReplyMessages
          : parsed.data.publicReplyMessage
            ? [parsed.data.publicReplyMessage]
            : [];
      const lineError = checkSocialReplyLines(platform, lines);
      if (lineError) return fail(400, lineError);
    }
    if (parsed.data.requireFollow === true) parsed.data.requireFollow = false;
    if (parsed.data.dmTriggerEnabled === true) parsed.data.dmTriggerEnabled = false;
    if (parsed.data.openingDmEnabled === true) parsed.data.openingDmEnabled = false;
    if (parsed.data.followUpEnabled === true) parsed.data.followUpEnabled = false;
    if (parsed.data.followReminderEnabled === true) parsed.data.followReminderEnabled = false;
    if (parsed.data.linkReminderEnabled === true) parsed.data.linkReminderEnabled = false;
  }

  if (existing.instagramAccount.platform === "FACEBOOK") {
    if (parsed.data.pendingNextReel === true) {
      return fail(
        400,
        "Next-post campaigns are Instagram only. For a Facebook Page, pick a post or any post."
      );
    }
    // No follow check exists for Pages; keep the stored flag honest.
    if (parsed.data.requireFollow === true) parsed.data.requireFollow = false;
  }

  const {
    trackedDestinationUrl,
    secondaryDestinationUrl,
    secondaryButtonLabel,
    ...automationData
  } = parsed.data;

  // Keep dependent fields consistent: any-word clears keywords; a disabled
  // opening DM clears its message and button.
  if (automationData.matchAnyWord === true) automationData.keywords = [];
  if (automationData.openingDmEnabled === false) {
    automationData.openingDmMessage = null;
    automationData.openingDmButtonLabel = null;
  }
  if (automationData.requireFollow === false) {
    automationData.followPromptMessage = null;
    automationData.followPromptButtonLabel = null;
  }
  if (automationData.followUpEnabled === false) {
    automationData.followUpMessage = null;
    automationData.followUpDelayMinutes = 0;
  }
  // Reminder DMs: keep the stored flags consistent with the rest of the
  // campaign, so a reminder can never be on for a campaign that cannot send it.
  // The follow reminder needs the follow gate (Instagram only); the link
  // reminder needs a tracked link, counted as it will be AFTER this update.
  {
    const existingLinkCount = await prisma.trackedLink.count({
      where: { automationId },
    });
    let linkCount = existingLinkCount;
    if (trackedDestinationUrl !== undefined && trackedDestinationUrl !== null) {
      if (trackedDestinationUrl === "") {
        if (linkCount > 0) linkCount -= 1;
      } else if (linkCount === 0) {
        linkCount += 1;
      }
    }
    if (secondaryDestinationUrl !== undefined && secondaryDestinationUrl !== null) {
      const hasSecond = linkCount >= 2;
      if (secondaryDestinationUrl === "") {
        if (hasSecond) linkCount -= 1;
      } else if (!hasSecond) {
        linkCount += 1;
      }
    }

    const requireFollowAfter =
      automationData.requireFollow ?? existing.requireFollow;
    const followAfter =
      (automationData.followReminderEnabled ?? existing.followReminderEnabled) &&
      requireFollowAfter &&
      existing.instagramAccount.platform === "INSTAGRAM";
    const linkAfter =
      (automationData.linkReminderEnabled ?? existing.linkReminderEnabled) &&
      linkCount > 0;

    if (
      automationData.followReminderEnabled !== undefined ||
      followAfter !== existing.followReminderEnabled
    ) {
      automationData.followReminderEnabled = followAfter;
    }
    if (
      automationData.linkReminderEnabled !== undefined ||
      linkAfter !== existing.linkReminderEnabled
    ) {
      automationData.linkReminderEnabled = linkAfter;
    }
    // A switched-off reminder drops its custom wording, like the follow-up does.
    if (!followAfter) automationData.followReminderMessage = null;
    if (!linkAfter) automationData.linkReminderMessage = null;
    if (typeof automationData.followReminderMessage === "string") {
      automationData.followReminderMessage =
        automationData.followReminderMessage.trim() || null;
    }
    if (typeof automationData.linkReminderMessage === "string") {
      automationData.linkReminderMessage =
        automationData.linkReminderMessage.trim() || null;
    }
    if (typeof automationData.itemName === "string") {
      automationData.itemName = automationData.itemName.trim() || null;
    }
  }
  // Any-post / next-reel campaigns carry no specific post.
  if (automationData.matchAnyPost === true || automationData.pendingNextReel === true) {
    automationData.postId = null;
    automationData.postUrl = null;
  }
  // Keep the public-reply variations list and the legacy single field in sync.
  if (automationData.publicReplyMessages !== undefined) {
    const list = automationData.publicReplyMessages
      .map((m) => m.trim())
      .filter(Boolean);
    automationData.publicReplyMessages = list;
    automationData.publicReplyMessage = list[0] ?? null;
  }
  if (automationData.publicReplyEnabled === false) {
    automationData.publicReplyMessages = [];
    automationData.publicReplyMessage = null;
  }

  const updated = await prisma.automation.update({
    where: { id: automationId },
    data: automationData,
  });

  // Update, create, or clear the campaign's primary tracked link when a
  // destination URL was supplied. `undefined` means "leave it alone".
  if (trackedDestinationUrl !== undefined && trackedDestinationUrl !== null) {
    const primaryLink = await prisma.trackedLink.findFirst({
      where: { automationId },
      orderBy: { createdAt: "asc" },
    });

    if (trackedDestinationUrl === "") {
      if (primaryLink) {
        await prisma.trackedLink.delete({ where: { id: primaryLink.id } });
      }
    } else if (primaryLink) {
      await prisma.trackedLink.update({
        where: { id: primaryLink.id },
        data: { destinationUrl: trackedDestinationUrl },
      });
    } else {
      await prisma.trackedLink.create({
        data: {
          workspaceId,
          automationId,
          slug: generateTrackedLinkSlug(),
          label: "Primary campaign link",
          destinationUrl: trackedDestinationUrl,
        },
      });
    }
  }

  // Update, create, or clear the campaign's second tracked link. It is always
  // the link at index [1] (ordered by createdAt), and its `label` holds the
  // second button's title.
  if (secondaryDestinationUrl !== undefined && secondaryDestinationUrl !== null) {
    const links = await prisma.trackedLink.findMany({
      where: { automationId },
      orderBy: { createdAt: "asc" },
    });
    const secondaryLink = links[1];
    const secondaryLabel = secondaryButtonLabel?.trim() || "Open link";

    if (secondaryDestinationUrl === "") {
      if (secondaryLink) {
        await prisma.trackedLink.delete({ where: { id: secondaryLink.id } });
      }
    } else if (secondaryLink) {
      await prisma.trackedLink.update({
        where: { id: secondaryLink.id },
        data: { destinationUrl: secondaryDestinationUrl, label: secondaryLabel },
      });
    } else {
      await prisma.trackedLink.create({
        data: {
          workspaceId,
          automationId,
          slug: generateTrackedLinkSlug(),
          label: secondaryLabel,
          destinationUrl: secondaryDestinationUrl,
        },
      });
    }
  }

  return { ok: true, status: 200, data: updated } as const;
}
