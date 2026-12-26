/**
 * Comment sweep for YouTube, Threads and TikTok campaigns (docs/social-replies.md).
 *
 * These platforms send OpenReply no comment webhooks it can use, so the worker
 * polls. Per connected account, each pass:
 *   1. reads the newest comments on every post a live campaign watches
 *      (YouTube: one channel-wide call, at most every SOCIAL_YOUTUBE_POLL_MINUTES),
 *   2. keeps comments that are recent, not ours, not hidden, not already
 *      answered by the owner, and match the campaign (any word or a keyword),
 *   3. claims each one in ProcessedComment BEFORE acting, so a comment is never
 *      answered twice (a failed reply is logged, not retried),
 *   4. likes it (TikTok only) and posts one of the campaign's public reply lines
 *      with its tracked link, spaced a few seconds apart.
 * A post-specific campaign wins over an any-post catch-all, as on Instagram.
 * DmLog rows record the outcome: status SENT means the public reply went out.
 */

import { prisma } from "@/lib/db/client";
import { renderMessageWithTracking } from "@/lib/tracking/message";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import { recordWorkerAlert } from "@/lib/ops/worker-health";
import {
  getFreshAccessToken,
  likeSocialComment,
  listSocialComments,
  listSocialPosts,
  replyToSocialComment,
  type SocialAccountRow,
} from "./accounts";
import { SOCIAL_PLATFORMS, SocialApiError, type SocialComment } from "./types";

function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const LOOKBACK_HOURS = () => envNumber("SOCIAL_LOOKBACK_HOURS", 72);
const MAX_REPLIES_PER_SWEEP = () => envNumber("SOCIAL_MAX_REPLIES_PER_SWEEP", 8);
const YOUTUBE_POLL_MINUTES = () => envNumber("SOCIAL_YOUTUBE_POLL_MINUTES", 10);
const CATCH_ALL_POSTS = () => envNumber("SOCIAL_CATCH_ALL_POSTS", 5);
const GAP_MIN_MS = () => envNumber("SOCIAL_REPLY_GAP_MIN_MS", 4000);
const GAP_MAX_MS = () => envNumber("SOCIAL_REPLY_GAP_MAX_MS", 12000);

export interface CampaignForSweep {
  id: string;
  name: string;
  workspaceId: string;
  instagramAccountId: string;
  postId: string | null;
  matchAnyPost: boolean;
  matchAnyWord: boolean;
  keywords: string[];
  wholeWordMatch: boolean;
  likeComment: boolean;
  publicReplyEnabled: boolean;
  publicReplyMessages: string[];
  publicReplyMessage: string | null;
  trackedLinks: { slug: string; destinationUrl: string }[];
}

export interface Candidate {
  comment: SocialComment;
  campaign: CampaignForSweep;
  matchedKeyword: string | null;
}

/**
 * Pick the comments to answer and the campaign each belongs to (pure, tested).
 * `processed` holds comment ids already claimed earlier.
 */
export function selectCandidates(
  comments: SocialComment[],
  campaigns: CampaignForSweep[],
  processed: Set<string>,
  now: Date,
  lookbackHours: number
): Candidate[] {
  const byPost = new Map<string, CampaignForSweep>();
  let catchAll: CampaignForSweep | null = null;
  for (const c of campaigns) {
    if (c.postId && !c.matchAnyPost) {
      if (!byPost.has(c.postId)) byPost.set(c.postId, c);
    } else if (c.matchAnyPost && !catchAll) {
      catchAll = c;
    }
  }
  const since = now.getTime() - lookbackHours * 3_600_000;
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const comment of comments) {
    if (seen.has(comment.id) || processed.has(comment.id)) continue;
    seen.add(comment.id);
    if (comment.isOwn || comment.hidden || comment.ownerReplied) continue;
    if (comment.createdAt.getTime() < since) continue;
    if (!comment.text.trim()) continue;
    const campaign = byPost.get(comment.postId) ?? catchAll;
    if (!campaign) continue;
    let matchedKeyword: string | null = null;
    if (!campaign.matchAnyWord) {
      const match = matchKeywords(comment.text, campaign.keywords, campaign.wholeWordMatch);
      if (!match.matched) continue;
      matchedKeyword = match.matchedKeyword;
    }
    out.push({ comment, campaign, matchedKeyword });
  }
  // Oldest first, so nobody waiting longer is skipped by a burst of new comments.
  return out.sort((a, b) => a.comment.createdAt.getTime() - b.comment.createdAt.getTime());
}

export function pickReplyLine(campaign: CampaignForSweep, random = Math.random): string | null {
  const pool =
    campaign.publicReplyMessages.length > 0
      ? campaign.publicReplyMessages
      : campaign.publicReplyMessage
        ? [campaign.publicReplyMessage]
        : [];
  if (pool.length === 0) return null;
  return pool[Math.floor(random() * pool.length)];
}

function errMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let running = false;
const lastYouTubePoll = new Map<string, number>();
const recentPostsCache = new Map<string, { at: number; ids: string[] }>();

async function recentPostIds(account: SocialAccountRow, token: string): Promise<string[]> {
  const cached = recentPostsCache.get(account.id);
  if (cached && Date.now() - cached.at < 30 * 60_000) return cached.ids;
  const posts = await listSocialPosts(account, CATCH_ALL_POSTS(), token);
  const ids = posts.map((p) => p.id);
  recentPostsCache.set(account.id, { at: Date.now(), ids });
  return ids;
}

async function collectComments(
  account: SocialAccountRow,
  token: string,
  campaigns: CampaignForSweep[]
): Promise<SocialComment[]> {
  if (account.platform === "YOUTUBE") {
    return listSocialComments(account, token, null);
  }
  const postIds = new Set(
    campaigns.filter((c) => c.postId && !c.matchAnyPost).map((c) => c.postId as string)
  );
  if (campaigns.some((c) => c.matchAnyPost)) {
    for (const id of await recentPostIds(account, token)) postIds.add(id);
  }
  const all: SocialComment[] = [];
  for (const postId of postIds) {
    try {
      all.push(...(await listSocialComments(account, token, postId)));
    } catch (error) {
      console.error(`[Social] ${account.platform} @${account.username} post ${postId}:`, errMessage(error));
    }
  }
  return all;
}

async function claim(account: SocialAccountRow, commentId: string): Promise<boolean> {
  try {
    await prisma.processedComment.create({
      data: { instagramAccountId: account.id, commentId, source: "POLLING" },
    });
    return true;
  } catch (error) {
    // Unique violation: another pass already claimed this comment.
    if ((error as { code?: string } | null)?.code === "P2002") {
      return false;
    }
    throw error;
  }
}

async function answer(account: SocialAccountRow, token: string, candidate: Candidate) {
  const { comment, campaign, matchedKeyword } = candidate;
  const where = { automationId_commentId: { automationId: campaign.id, commentId: comment.id } };
  await prisma.dmLog.upsert({
    where,
    create: {
      workspaceId: campaign.workspaceId,
      automationId: campaign.id,
      instagramAccountId: account.id,
      commenterId: comment.authorId,
      commenterName: comment.authorName,
      commentText: comment.text.slice(0, 2000),
      commentId: comment.id,
      matchedKeyword,
      status: "PENDING",
      attempts: 1,
    },
    // A comment the platform refused earlier comes back here for another try.
    update: { status: "PENDING", attempts: { increment: 1 } },
  });

  if (campaign.likeComment) {
    try {
      if (await likeSocialComment(account, token, comment)) {
        await prisma.dmLog.update({ where, data: { commentLikedAt: new Date(), commentLikeError: null } });
      }
    } catch (error) {
      console.error(`[Social] ${account.platform} @${account.username}: like failed on ${comment.id}:`, errMessage(error));
      await prisma.dmLog.update({ where, data: { commentLikeError: errMessage(error) } });
    }
  }

  const line = campaign.publicReplyEnabled ? pickReplyLine(campaign) : null;
  if (!line) {
    await prisma.dmLog.update({
      where,
      data: { status: "SKIPPED_NO_MATCH", errorMessage: "No public reply lines on this campaign" },
    });
    return;
  }
  const text = renderMessageWithTracking({
    message: line,
    commenterName: comment.authorName,
    trackedLinks: campaign.trackedLinks,
  });
  try {
    await replyToSocialComment(account, token, comment, text);
    const sentAt = new Date();
    await prisma.dmLog.update({
      where,
      data: { status: "SENT", publicReplySentAt: sentAt, publicReplyError: null, errorMessage: null },
    });
    console.log(`[Social] ${account.platform} @${account.username}: replied to ${comment.id} (${campaign.name})`);
  } catch (error) {
    await prisma.dmLog.update({
      where,
      data: { status: "FAILED", publicReplyError: errMessage(error), errorMessage: errMessage(error) },
    });
    throw error;
  }
}

// After this many refused tries a comment stays claimed, so one comment the
// platform will never accept (deleted, blocked) cannot hold up the queue.
const MAX_ATTEMPTS = 3;

async function attemptsSoFar(candidate: Candidate): Promise<number> {
  const row = await prisma.dmLog.findUnique({
    where: {
      automationId_commentId: { automationId: candidate.campaign.id, commentId: candidate.comment.id },
    },
    select: { attempts: true },
  });
  return row?.attempts ?? MAX_ATTEMPTS;
}

async function sweepAccount(account: SocialAccountRow, campaigns: CampaignForSweep[], now: Date) {
  if (account.platform === "YOUTUBE") {
    const last = lastYouTubePoll.get(account.id) ?? 0;
    if (now.getTime() - last < YOUTUBE_POLL_MINUTES() * 60_000) return;
    lastYouTubePoll.set(account.id, now.getTime());
  }

  const token = await getFreshAccessToken(account);
  const comments = await collectComments(account, token, campaigns);
  if (comments.length === 0) return;

  const processedRows = await prisma.processedComment.findMany({
    where: { commentId: { in: comments.map((c) => c.id) } },
    select: { commentId: true },
  });
  const processed = new Set(processedRows.map((r) => r.commentId));
  const candidates = selectCandidates(comments, campaigns, processed, now, LOOKBACK_HOURS()).slice(
    0,
    MAX_REPLIES_PER_SWEEP()
  );

  let first = true;
  for (const candidate of candidates) {
    if (!(await claim(account, candidate.comment.id))) continue;
    if (!first) {
      const min = GAP_MIN_MS();
      const max = Math.max(min, GAP_MAX_MS());
      await sleep(min + Math.random() * (max - min));
    }
    first = false;
    try {
      await answer(account, token, candidate);
    } catch (error) {
      console.error(`[Social] ${account.platform} @${account.username} reply failed:`, errMessage(error));
      // The platform refused it, so nothing was posted: release the claim and
      // the comment is tried again next pass. Unknown outcomes (timeouts, 5xx)
      // stay claimed, because a second reply is worse than none.
      if (error instanceof SocialApiError && error.rejected && (await attemptsSoFar(candidate)) < MAX_ATTEMPTS) {
        await prisma.processedComment
          .delete({ where: { commentId: candidate.comment.id } })
          .catch(() => undefined);
      }
      if (error instanceof SocialApiError && error.authFailed) throw error;
      // Stop this account for this pass: whatever failed (quota, a bad reply
      // line, an outage) would most likely fail for the next comment too.
      return;
    }
  }
}

/** One pass over every live YouTube / Threads / TikTok campaign. Never overlaps itself. */
export async function sweepSocialComments(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const automations = await prisma.automation.findMany({
      where: {
        isActive: true,
        instagramAccount: { platform: { in: [...SOCIAL_PLATFORMS] } },
      },
      select: {
        id: true,
        name: true,
        workspaceId: true,
        instagramAccountId: true,
        postId: true,
        matchAnyPost: true,
        matchAnyWord: true,
        keywords: true,
        wholeWordMatch: true,
        likeComment: true,
        publicReplyEnabled: true,
        publicReplyMessages: true,
        publicReplyMessage: true,
        trackedLinks: { select: { slug: true, destinationUrl: true }, orderBy: { createdAt: "asc" } },
        instagramAccount: {
          select: {
            id: true,
            workspaceId: true,
            platform: true,
            instagramId: true,
            username: true,
            accessToken: true,
            tokenExpiresAt: true,
            refreshToken: true,
            refreshTokenExpiresAt: true,
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    const byAccount = new Map<string, { account: SocialAccountRow; campaigns: CampaignForSweep[] }>();
    for (const a of automations) {
      const entry = byAccount.get(a.instagramAccountId) ?? {
        account: a.instagramAccount,
        campaigns: [],
      };
      entry.campaigns.push({
        id: a.id,
        name: a.name,
        workspaceId: a.workspaceId,
        instagramAccountId: a.instagramAccountId,
        postId: a.postId,
        matchAnyPost: a.matchAnyPost,
        matchAnyWord: a.matchAnyWord,
        keywords: a.keywords,
        wholeWordMatch: a.wholeWordMatch,
        likeComment: a.likeComment,
        publicReplyEnabled: a.publicReplyEnabled,
        publicReplyMessages: a.publicReplyMessages,
        publicReplyMessage: a.publicReplyMessage,
        trackedLinks: a.trackedLinks,
      });
      byAccount.set(a.instagramAccountId, entry);
    }

    for (const { account, campaigns } of byAccount.values()) {
      try {
        await sweepAccount(account, campaigns, now);
      } catch (error) {
        const message = `${account.platform} @${account.username}: ${errMessage(error)}`;
        console.error("[Social] Sweep failed:", message);
        if (error instanceof SocialApiError && error.authFailed) {
          await recordWorkerAlert({
            level: "error",
            message: `Reconnect needed. ${message}`,
            instagramAccountId: account.id,
          }).catch(() => undefined);
        }
      }
    }
  } finally {
    running = false;
  }
}
