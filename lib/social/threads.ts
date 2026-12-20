/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed third-party API JSON, parsed defensively below */
/**
 * Threads API for comment replies (docs/social-replies.md).
 *
 * - New comments: GET /{media-id}/replies (top-level replies on our post).
 * - Reply: POST /me/threads with media_type=TEXT + reply_to_id, then
 *   POST /me/threads_publish?creation_id=... (two steps, like any Threads post).
 * - No like and no DM endpoint exist, so likeComment is ignored here.
 * - Permissions: threads_basic, threads_content_publish, threads_manage_replies,
 *   threads_read_replies. Our own account is an app tester, so no App Review.
 * - Limits: 1,000 replies per 24 h, 500 characters, at most 5 links per post.
 * - Tokens: long-lived 60 days, refreshed with th_refresh_token.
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

export const THREADS_SCOPES = [
  "threads_basic",
  "threads_content_publish",
  "threads_manage_replies",
  "threads_read_replies",
];
export const THREADS_OAUTH_ENV = ["THREADS_APP_ID", "THREADS_APP_SECRET"] as const;
export const THREADS_MAX_CHARS = 500;

function graphBase(): string {
  return (process.env.THREADS_GRAPH_BASE ?? "https://graph.threads.net").replace(/\/$/, "");
}

function api(): string {
  return `${graphBase()}/${process.env.THREADS_API_VERSION ?? "v1.0"}`;
}

async function call(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const response = await fetch(url, init);
  const body = (await readJson(response)) as Record<string, any> | null;
  if (!response.ok || body?.error) {
    const code = body?.error?.code;
    throw new SocialApiError(
      `Threads ${response.status}: ${describeErrorBody(body)}`,
      "THREADS",
      response.status,
      response.status === 401 || code === 190
    );
  }
  return body ?? {};
}

function withToken(url: string, accessToken: string, params: Record<string, string> = {}) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("access_token", accessToken);
  return u.toString();
}

export function getThreadsAuthorizationUrl(redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: requireEnv("THREADS_APP_ID"),
    redirect_uri: redirectUri,
    scope: THREADS_SCOPES.join(","),
    response_type: "code",
    state,
  });
  return `https://threads.net/oauth/authorize?${params}`;
}

/** Code -> short-lived token -> long-lived (60 day) token. */
export async function exchangeThreadsCode(
  code: string,
  redirectUri: string
): Promise<TokenSet & { userId: string }> {
  const short = await call(`${graphBase()}/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: requireEnv("THREADS_APP_ID"),
      client_secret: requireEnv("THREADS_APP_SECRET"),
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code,
    }),
  });
  const long = await call(
    withToken(`${graphBase()}/access_token`, String(short.access_token), {
      grant_type: "th_exchange_token",
      client_secret: requireEnv("THREADS_APP_SECRET"),
    })
  );
  return {
    userId: String(short.user_id ?? ""),
    accessToken: String(long.access_token),
    accessTokenExpiresAt: new Date(Date.now() + Number(long.expires_in ?? 5184000) * 1000),
    refreshToken: null,
    refreshTokenExpiresAt: null,
  };
}

/** Extends a long-lived token by another 60 days (token must be at least 24 h old). */
export async function refreshThreadsToken(accessToken: string): Promise<TokenSet> {
  const body = await call(
    withToken(`${graphBase()}/refresh_access_token`, accessToken, {
      grant_type: "th_refresh_token",
    })
  );
  return {
    accessToken: String(body.access_token),
    accessTokenExpiresAt: new Date(Date.now() + Number(body.expires_in ?? 5184000) * 1000),
    refreshToken: null,
    refreshTokenExpiresAt: null,
  };
}

export async function getThreadsProfile(
  accessToken: string
): Promise<{ id: string; username: string; name: string | null }> {
  const body = await call(withToken(`${api()}/me`, accessToken, { fields: "id,username,name" }));
  return {
    id: String(body.id),
    username: String(body.username ?? ""),
    name: (body.name as string | undefined) ?? null,
  };
}

export async function listThreadsPosts(accessToken: string, limit: number): Promise<SocialPost[]> {
  const body = await call(
    withToken(`${api()}/me/threads`, accessToken, {
      fields: "id,text,permalink,timestamp,media_type",
      limit: String(Math.min(Math.max(limit, 1), 50)),
    })
  );
  return ((body.data as Record<string, any>[] | undefined) ?? []).map((p) => ({
    id: String(p.id),
    caption: p.text ?? null,
    permalink: p.permalink ?? null,
    timestamp: p.timestamp ?? null,
    comments: null,
  }));
}

/** Parse one /replies item (exported for tests). */
export function parseThreadsReply(
  item: Record<string, any>,
  postId: string,
  ownUsername: string
): SocialComment {
  const username = item.username ? String(item.username) : null;
  return {
    id: String(item.id),
    postId,
    text: String(item.text ?? ""),
    // Threads exposes no replier user id on this edge, only the username.
    authorId: username ?? String(item.id),
    authorName: username,
    createdAt: new Date(item.timestamp ?? 0),
    isOwn:
      item.is_reply_owned_by_me === true ||
      (username !== null && username.toLowerCase() === ownUsername.toLowerCase()),
    ownerReplied: false,
    hidden: item.hide_status != null && item.hide_status !== "NOT_HUSHED" && item.hide_status !== "UNHUSHED",
  };
}

export async function listThreadsReplies(
  accessToken: string,
  postId: string,
  ownUsername: string
): Promise<SocialComment[]> {
  const body = await call(
    withToken(`${api()}/${encodeURIComponent(postId)}/replies`, accessToken, {
      fields: "id,text,username,timestamp,is_reply_owned_by_me,hide_status",
      limit: "100",
    })
  );
  return ((body.data as Record<string, any>[] | undefined) ?? [])
    .map((item) => parseThreadsReply(item, postId, ownUsername))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export async function replyToThreadsComment(
  accessToken: string,
  replyToId: string,
  text: string
): Promise<string> {
  if ([...text].length > THREADS_MAX_CHARS) {
    throw new SocialApiError(
      `Reply is longer than ${THREADS_MAX_CHARS} characters`,
      "THREADS",
      null,
      false,
      true
    );
  }
  const container = await call(`${api()}/me/threads`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      media_type: "TEXT",
      text,
      reply_to_id: replyToId,
      access_token: accessToken,
    }),
  });
  const published = await call(`${api()}/me/threads_publish`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      creation_id: String(container.id),
      access_token: accessToken,
    }),
  });
  return String(published.id ?? "");
}
