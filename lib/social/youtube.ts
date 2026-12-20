/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed third-party API JSON, parsed defensively below */
/**
 * YouTube Data API v3 for comment replies (docs/social-replies.md).
 *
 * - New comments: commentThreads.list with allThreadsRelatedToChannelId, one
 *   call for the whole channel (1 quota unit), newest first. No webhooks exist.
 * - Reply: comments.insert with snippet.parentId (50 quota units).
 * - No like and no DM endpoint exist, so likeComment is ignored here.
 * - Scope: https://www.googleapis.com/auth/youtube.force-ssl
 */

import { requireEnv } from "@/lib/env";
import {
  describeErrorBody,
  readJson,
  SocialApiError,
  type SocialComment,
  type SocialPost,
  type TokenSet,
} from "./types";

const API = "https://www.googleapis.com/youtube/v3";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";

export const YOUTUBE_OAUTH_ENV = ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET"] as const;

async function call(
  url: string,
  init: RequestInit & { accessToken?: string } = {}
): Promise<Record<string, unknown>> {
  const headers = new Headers(init.headers);
  if (init.accessToken) headers.set("Authorization", `Bearer ${init.accessToken}`);
  const response = await fetch(url, { ...init, headers });
  const body = (await readJson(response)) as Record<string, unknown> | null;
  if (!response.ok) {
    throw new SocialApiError(
      `YouTube ${response.status}: ${describeErrorBody(body)}`,
      "YOUTUBE",
      response.status,
      response.status === 401 || (body?.error === "invalid_grant")
    );
  }
  return body ?? {};
}

export function getYouTubeAuthorizationUrl(redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: requireEnv("YOUTUBE_CLIENT_ID"),
    redirect_uri: redirectUri,
    response_type: "code",
    scope: YOUTUBE_SCOPE,
    access_type: "offline",
    // Always ask again so Google returns a refresh token every time.
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_URL}?${params}`;
}

function toTokenSet(body: Record<string, unknown>, previousRefresh: string | null): TokenSet {
  const expiresIn = Number(body.expires_in ?? 3600);
  return {
    accessToken: String(body.access_token ?? ""),
    accessTokenExpiresAt: new Date(Date.now() + expiresIn * 1000),
    // Google only sends a refresh token on the first consent; keep the old one.
    refreshToken: (body.refresh_token as string | undefined) ?? previousRefresh,
    refreshTokenExpiresAt: null,
  };
}

export async function exchangeYouTubeCode(code: string, redirectUri: string): Promise<TokenSet> {
  const body = await call(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: requireEnv("YOUTUBE_CLIENT_ID"),
      client_secret: requireEnv("YOUTUBE_CLIENT_SECRET"),
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }),
  });
  return toTokenSet(body, null);
}

export async function refreshYouTubeToken(refreshToken: string): Promise<TokenSet> {
  const body = await call(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: requireEnv("YOUTUBE_CLIENT_ID"),
      client_secret: requireEnv("YOUTUBE_CLIENT_SECRET"),
      grant_type: "refresh_token",
    }),
  });
  return toTokenSet(body, refreshToken);
}

export interface YouTubeChannel {
  id: string;
  title: string;
  handle: string | null;
  uploadsPlaylistId: string | null;
}

export async function getMyYouTubeChannel(accessToken: string): Promise<YouTubeChannel> {
  const body = await call(`${API}/channels?part=snippet,contentDetails&mine=true`, {
    accessToken,
  });
  const item = (body.items as Record<string, any>[] | undefined)?.[0];
  if (!item) {
    throw new SocialApiError("This Google login has no YouTube channel", "YOUTUBE");
  }
  return {
    id: String(item.id),
    title: String(item.snippet?.title ?? ""),
    handle: item.snippet?.customUrl ?? null,
    uploadsPlaylistId: item.contentDetails?.relatedPlaylists?.uploads ?? null,
  };
}

export async function listYouTubeRecentVideos(
  accessToken: string,
  channelId: string,
  limit: number
): Promise<SocialPost[]> {
  // The uploads playlist of a channel is its id with "UC" swapped for "UU".
  const playlistId = channelId.startsWith("UC") ? `UU${channelId.slice(2)}` : channelId;
  const params = new URLSearchParams({
    part: "snippet,contentDetails",
    playlistId,
    maxResults: String(Math.min(Math.max(limit, 1), 50)),
  });
  const body = await call(`${API}/playlistItems?${params}`, { accessToken });
  return ((body.items as Record<string, any>[] | undefined) ?? []).map((item) => {
    const videoId = String(item.contentDetails?.videoId ?? item.snippet?.resourceId?.videoId);
    return {
      id: videoId,
      caption: item.snippet?.title ?? null,
      permalink: `https://www.youtube.com/shorts/${videoId}`,
      timestamp: item.contentDetails?.videoPublishedAt ?? item.snippet?.publishedAt ?? null,
      comments: null,
    };
  });
}

/** Parse one commentThreads item (exported for tests). */
export function parseYouTubeThread(item: Record<string, any>, channelId: string): SocialComment {
  const top = item.snippet?.topLevelComment ?? {};
  const s = top.snippet ?? {};
  const authorId = String(s.authorChannelId?.value ?? "");
  const replies: Record<string, any>[] = item.replies?.comments ?? [];
  return {
    // Replies are inserted with parentId = the top-level comment id.
    id: String(top.id ?? item.id),
    postId: String(item.snippet?.videoId ?? s.videoId ?? ""),
    text: String(s.textOriginal ?? s.textDisplay ?? ""),
    authorId,
    authorName: s.authorDisplayName ? String(s.authorDisplayName).replace(/^@/, "") : null,
    createdAt: new Date(s.publishedAt ?? 0),
    isOwn: authorId === channelId,
    ownerReplied: replies.some((r) => r.snippet?.authorChannelId?.value === channelId),
    hidden: s.moderationStatus != null && s.moderationStatus !== "published",
  };
}

/** Newest top-level comments across every video of the channel. */
export async function listYouTubeChannelComments(
  accessToken: string,
  channelId: string,
  maxResults = 50
): Promise<SocialComment[]> {
  const params = new URLSearchParams({
    part: "snippet,replies",
    allThreadsRelatedToChannelId: channelId,
    order: "time",
    textFormat: "plainText",
    maxResults: String(Math.min(Math.max(maxResults, 1), 100)),
  });
  const body = await call(`${API}/commentThreads?${params}`, { accessToken });
  return ((body.items as Record<string, any>[] | undefined) ?? []).map((item) =>
    parseYouTubeThread(item, channelId)
  );
}

export async function replyToYouTubeComment(
  accessToken: string,
  parentCommentId: string,
  text: string
): Promise<string> {
  const body = await call(`${API}/comments?part=snippet`, {
    method: "POST",
    accessToken,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ snippet: { parentId: parentCommentId, textOriginal: text } }),
  });
  return String(body.id ?? "");
}
