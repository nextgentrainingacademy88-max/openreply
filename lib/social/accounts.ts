/**
 * Token handling and per-platform dispatch for YouTube / Threads / TikTok
 * accounts (docs/social-replies.md). Tokens are stored encrypted on
 * InstagramAccount like the Meta tokens; refreshed tokens are written back.
 */

import { prisma } from "@/lib/db/client";
import { decryptToken, encryptToken } from "@/lib/meta/oauth";
import {
  fromStoredAccountId,
  SocialApiError,
  toStoredAccountId,
  type SocialComment,
  type SocialPlatform,
  type SocialPost,
  type TokenSet,
} from "./types";
import * as youtube from "./youtube";
import * as threads from "./threads";
import * as tiktok from "./tiktok";

export interface SocialAccountRow {
  id: string;
  workspaceId: string;
  platform: string;
  instagramId: string;
  username: string;
  accessToken: string;
  tokenExpiresAt: Date | null;
  refreshToken: string | null;
  refreshTokenExpiresAt: Date | null;
}

// Refresh this long before the access token runs out.
const ACCESS_MARGIN_MS: Record<SocialPlatform, number> = {
  YOUTUBE: 5 * 60_000,
  TIKTOK: 30 * 60_000,
  // Threads long-lived tokens last 60 days; renew in the last 10.
  THREADS: 10 * 24 * 60 * 60_000,
};

async function refresh(platform: SocialPlatform, account: SocialAccountRow): Promise<TokenSet> {
  if (platform === "THREADS") {
    return threads.refreshThreadsToken(decryptToken(account.accessToken));
  }
  if (!account.refreshToken) {
    throw new SocialApiError("No refresh token stored, reconnect the account", platform, null, true);
  }
  const refreshToken = decryptToken(account.refreshToken);
  if (platform === "YOUTUBE") return youtube.refreshYouTubeToken(refreshToken);
  const tokens = await tiktok.refreshTikTokToken(refreshToken);
  return {
    ...tokens,
    refreshTokenExpiresAt: tokens.refreshTokenExpiresAt ?? account.refreshTokenExpiresAt,
  };
}

function usable(platform: SocialPlatform, expiresAt: Date | null): boolean {
  return (expiresAt?.getTime() ?? 0) - ACCESS_MARGIN_MS[platform] > Date.now();
}

/**
 * A working access token, refreshed and saved first when it is about to expire.
 * The save is conditional on the row not having changed, so when the worker and
 * the web app refresh at the same moment only one write wins and the other
 * re-reads it. The in-memory row is updated so later calls in the same pass
 * never refresh again with a stale refresh token.
 */
export async function getFreshAccessToken(account: SocialAccountRow): Promise<string> {
  const platform = account.platform as SocialPlatform;
  if (account.accessToken && usable(platform, account.tokenExpiresAt)) {
    return decryptToken(account.accessToken);
  }
  const previousExpiry = account.tokenExpiresAt;
  try {
    const tokens = await refresh(platform, account);
    const encrypted = {
      accessToken: encryptToken(tokens.accessToken),
      tokenExpiresAt: tokens.accessTokenExpiresAt,
      ...(tokens.refreshToken ? { refreshToken: encryptToken(tokens.refreshToken) } : {}),
      ...(tokens.refreshTokenExpiresAt ? { refreshTokenExpiresAt: tokens.refreshTokenExpiresAt } : {}),
    };
    const { count } = await prisma.instagramAccount.updateMany({
      where: { id: account.id, tokenExpiresAt: previousExpiry },
      data: encrypted,
    });
    if (count === 0) {
      const latest = await rereadUsable(account);
      if (latest) return latest;
    }
    Object.assign(account, encrypted);
    return tokens.accessToken;
  } catch (error) {
    // Someone else may have refreshed meanwhile.
    const latest = await rereadUsable(account);
    if (latest) return latest;
    // A Threads token that is still valid keeps working even if renewal fails.
    if (platform === "THREADS" && account.accessToken && (previousExpiry?.getTime() ?? 0) > Date.now()) {
      console.warn("[Social] Threads token refresh failed, using current token:", (error as Error).message);
      return decryptToken(account.accessToken);
    }
    throw error;
  }
}

async function rereadUsable(account: SocialAccountRow): Promise<string | null> {
  const row = await prisma.instagramAccount.findUnique({
    where: { id: account.id },
    select: { accessToken: true, tokenExpiresAt: true, refreshToken: true, refreshTokenExpiresAt: true },
  });
  if (!row || !usable(account.platform as SocialPlatform, row.tokenExpiresAt)) return null;
  Object.assign(account, row);
  return decryptToken(row.accessToken);
}

/** Create or update a connected account after an OAuth round trip. */
export async function upsertSocialAccount(input: {
  workspaceId: string;
  platform: SocialPlatform;
  rawId: string;
  username: string;
  name: string | null;
  tokens: TokenSet;
}): Promise<{ ok: true; id: string } | { ok: false; reason: "already_connected" }> {
  const instagramId = toStoredAccountId(input.platform, input.rawId);
  const existing = await prisma.instagramAccount.findUnique({
    where: { instagramId },
    select: { workspaceId: true },
  });
  if (existing && existing.workspaceId !== input.workspaceId) {
    return { ok: false, reason: "already_connected" };
  }
  const data = {
    workspaceId: input.workspaceId,
    platform: input.platform,
    username: input.username,
    name: input.name,
    accessToken: encryptToken(input.tokens.accessToken),
    tokenExpiresAt: input.tokens.accessTokenExpiresAt,
    refreshToken: input.tokens.refreshToken ? encryptToken(input.tokens.refreshToken) : null,
    refreshTokenExpiresAt: input.tokens.refreshTokenExpiresAt,
    // No Meta webhooks for these platforms: comments are polled.
    webhookSubscribed: false,
  };
  const row = await prisma.instagramAccount.upsert({
    where: { instagramId },
    create: { instagramId, ...data },
    update: data,
    select: { id: true },
  });
  return { ok: true, id: row.id };
}

export function rawAccountId(account: SocialAccountRow): string {
  return fromStoredAccountId(account.platform as SocialPlatform, account.instagramId);
}

export async function listSocialPosts(
  account: SocialAccountRow,
  limit: number,
  accessToken?: string
): Promise<SocialPost[]> {
  const token = accessToken ?? (await getFreshAccessToken(account));
  const rawId = rawAccountId(account);
  switch (account.platform as SocialPlatform) {
    case "YOUTUBE":
      return youtube.listYouTubeRecentVideos(token, rawId, limit);
    case "THREADS":
      return threads.listThreadsPosts(token, limit);
    case "TIKTOK":
      return tiktok.listTikTokVideos(token, rawId, limit);
  }
}

/** Newest comments on one post (YouTube: on the whole channel, postId ignored). */
export async function listSocialComments(
  account: SocialAccountRow,
  token: string,
  postId: string | null
): Promise<SocialComment[]> {
  const rawId = rawAccountId(account);
  switch (account.platform as SocialPlatform) {
    case "YOUTUBE":
      return youtube.listYouTubeChannelComments(token, rawId);
    case "THREADS":
      return postId ? threads.listThreadsReplies(token, postId, account.username) : [];
    case "TIKTOK":
      return postId ? tiktok.listTikTokComments(token, rawId, postId) : [];
  }
}

export async function replyToSocialComment(
  account: SocialAccountRow,
  token: string,
  comment: SocialComment,
  text: string
): Promise<string> {
  switch (account.platform as SocialPlatform) {
    case "YOUTUBE":
      return youtube.replyToYouTubeComment(token, comment.id, text);
    case "THREADS":
      return threads.replyToThreadsComment(token, comment.id, text);
    case "TIKTOK":
      return tiktok.replyToTikTokComment(token, rawAccountId(account), comment.postId, comment.id, text);
  }
}

/** Only TikTok can like a comment through its API. Returns false when unsupported. */
export async function likeSocialComment(
  account: SocialAccountRow,
  token: string,
  comment: SocialComment
): Promise<boolean> {
  if (account.platform !== "TIKTOK") return false;
  await tiktok.likeTikTokComment(token, rawAccountId(account), comment.postId, comment.id);
  return true;
}
