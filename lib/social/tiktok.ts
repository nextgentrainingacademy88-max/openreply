/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed third-party API JSON, parsed defensively below */
/**
 * TikTok comment replies through TikTok's official Social MCP server
 * (docs/social-replies.md). The server wraps the TikTok API for Business
 * "Accounts API" comment endpoints, needs no developer app, and authorizes with
 * OAuth 2.0 + PKCE and a client registered once by Dynamic Client Registration
 * (scripts/register-tiktok-mcp-client.mjs -> TIKTOK_MCP_CLIENT_ID).
 *
 * Tools used (JSON-RPC tools/call):
 *   account_user_get                 -> /business/get/
 *   account_user_post_list_get       -> /business/video/list/
 *   account_user_comment_list_get    -> /business/comment/list/
 *   account_user_comment_reply_create-> /business/comment/reply/create/
 *   account_user_comment_like_update -> /business/comment/like/
 *
 * Access token: 1 day. Refresh token: 1 year. Limit: 6 calls/s per tool per user.
 * TikTok hides many near-identical replies sent in a short time as spam, so the
 * sweep rotates the campaign's reply lines and spaces the replies out.
 */

import { createHash, randomBytes } from "crypto";
import { requireEnv } from "@/lib/env";
import {
  describeErrorBody,
  readJson,
  SocialApiError,
  type SocialComment,
  type SocialPost,
  type TokenSet,
} from "./types";

export const TIKTOK_MCP_SERVER =
  process.env.TIKTOK_MCP_SERVER_URL ??
  "https://business-api.tiktok.com/open_mcp/tt-ads-mcp-organic-social";
const OAUTH_BASE = `${TIKTOK_MCP_SERVER}/oauth/tiktok`;
export const TIKTOK_OAUTH_ENV = ["TIKTOK_MCP_CLIENT_ID"] as const;

// ---------------------------------------------------------------- OAuth

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url"); // 64 chars
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function getTikTokAuthorizationUrl(
  redirectUri: string,
  state: string,
  codeChallenge: string
): string {
  const params = new URLSearchParams({
    response_type: "code",
    resource: TIKTOK_MCP_SERVER,
    client_id: requireEnv("TIKTOK_MCP_CLIENT_ID"),
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
  });
  return `${OAUTH_BASE}/authorize?${params}`;
}

async function tokenRequest(params: Record<string, string>): Promise<TokenSet> {
  const response = await fetch(`${OAUTH_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: requireEnv("TIKTOK_MCP_CLIENT_ID"), ...params }),
  });
  const body = (await readJson(response)) as Record<string, any> | null;
  if (!response.ok || !body?.access_token) {
    throw new SocialApiError(
      `TikTok token ${response.status}: ${describeErrorBody(body)}`,
      "TIKTOK",
      response.status,
      response.status === 400 || response.status === 401
    );
  }
  const now = Date.now();
  return {
    openId: (body.open_id as string | undefined) ?? (body.business_id as string | undefined) ?? null,
    accessToken: String(body.access_token),
    accessTokenExpiresAt: new Date(now + Number(body.expires_in ?? 86400) * 1000),
    refreshToken: (body.refresh_token as string | undefined) ?? params.refresh_token ?? null,
    refreshTokenExpiresAt: body.refresh_token_expires_in
      ? new Date(now + Number(body.refresh_token_expires_in) * 1000)
      : null,
  };
}

export function exchangeTikTokCode(
  code: string,
  verifier: string,
  redirectUri: string
): Promise<TokenSet> {
  return tokenRequest({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
  });
}

export async function refreshTikTokToken(refreshToken: string): Promise<TokenSet> {
  const tokens = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
  // Keep the old refresh token's expiry when TikTok does not send a new one.
  return tokens;
}

// ---------------------------------------------------------------- MCP calls

type ToolSchemas = Map<string, Set<string> | null>;
const schemaCache = new Map<string, { at: number; tools: ToolSchemas }>();
const SCHEMA_TTL_MS = 6 * 60 * 60 * 1000;
let rpcId = 0;

/** Parse a JSON-RPC reply sent as plain JSON or as a text/event-stream. */
export function parseRpcBody(contentType: string | null, text: string): Record<string, any> | null {
  if (!text) return null;
  if (contentType?.includes("text/event-stream")) {
    let last: Record<string, any> | null = null;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      try {
        const parsed = JSON.parse(line.slice(5).trim());
        if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) last = parsed;
      } catch {
        // ignore keep-alives
      }
    }
    return last;
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

async function rpc(accessToken: string, method: string, params: Record<string, unknown>) {
  const response = await fetch(TIKTOK_MCP_SERVER, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const body = parseRpcBody(response.headers.get("content-type"), await response.text());
  if (!response.ok || body?.error) {
    throw new SocialApiError(
      `TikTok MCP ${response.status} ${method}: ${describeErrorBody(body?.error ?? body)}`,
      "TIKTOK",
      response.status,
      response.status === 401
    );
  }
  return body?.result as Record<string, any> | undefined;
}

/** The Business API envelope inside a tool result: { code, message, data }. */
export function unwrapToolResult(result: Record<string, any> | undefined, tool: string) {
  const text = result?.content?.find?.((c: any) => c?.type === "text")?.text;
  let payload: Record<string, any> | null = null;
  if (typeof text === "string") {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { message: text };
    }
  } else if (result?.structuredContent) {
    payload = result.structuredContent;
  }
  if (result?.isError || (payload && payload.code !== undefined && payload.code !== 0)) {
    const code = payload?.code;
    throw new SocialApiError(
      `TikTok ${tool}: ${payload?.message ?? text ?? "error"}${code !== undefined ? ` (code ${code})` : ""}`,
      "TIKTOK",
      null,
      code === 40104 || code === 40105,
      // A Business API error code means TikTok refused the call: nothing posted.
      true
    );
  }
  return (payload?.data ?? payload ?? {}) as Record<string, any>;
}

async function toolSchemas(accessToken: string): Promise<ToolSchemas> {
  const cached = schemaCache.get(accessToken);
  if (cached && Date.now() - cached.at < SCHEMA_TTL_MS) return cached.tools;
  const tools: ToolSchemas = new Map();
  try {
    const result = await rpc(accessToken, "tools/list", {});
    for (const tool of (result?.tools as any[]) ?? []) {
      const props = tool?.inputSchema?.properties;
      tools.set(String(tool.name), props ? new Set(Object.keys(props)) : null);
    }
  } catch (error) {
    console.warn("[TikTok] tools/list failed, sending every argument:", (error as Error).message);
  }
  schemaCache.set(accessToken, { at: Date.now(), tools });
  return tools;
}

/**
 * Call a tool, sending only the arguments its input schema declares (the MCP
 * server may fill business_id itself). Unknown schema = send them all.
 */
async function callTool(
  accessToken: string,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, any>> {
  const schemas = await toolSchemas(accessToken);
  const allowed = schemas.get(name);
  const filtered = Object.fromEntries(
    Object.entries(args).filter(
      ([key, value]) => value !== undefined && value !== null && (!allowed || allowed.has(key))
    )
  );
  const result = await rpc(accessToken, "tools/call", { name, arguments: filtered });
  return unwrapToolResult(result, name);
}

// ---------------------------------------------------------------- Account API

export interface TikTokAccount {
  id: string;
  username: string;
  displayName: string | null;
}

export async function getTikTokAccount(
  accessToken: string,
  businessId?: string | null
): Promise<TikTokAccount> {
  const data = await callTool(accessToken, "account_user_get", {
    business_id: businessId ?? undefined,
    fields: ["username", "display_name", "profile_image", "followers_count"],
  });
  const username = String(data.username ?? data.user?.username ?? "");
  const id = String(
    businessId ?? data.business_id ?? data.open_id ?? data.unique_id ?? username
  );
  if (!id) throw new SocialApiError("TikTok returned no account id", "TIKTOK");
  return {
    id,
    username,
    displayName: (data.display_name as string | undefined) ?? null,
  };
}

export async function listTikTokVideos(
  accessToken: string,
  businessId: string,
  limit: number
): Promise<SocialPost[]> {
  const data = await callTool(accessToken, "account_user_post_list_get", {
    business_id: businessId,
    fields: ["item_id", "create_time", "caption", "share_url", "comments"],
    max_count: Math.min(Math.max(limit, 1), 20),
  });
  return ((data.videos as any[]) ?? []).map((v) => ({
    id: String(v.item_id ?? v.video_id ?? v.id),
    caption: v.caption ?? null,
    permalink: v.share_url ?? null,
    timestamp: v.create_time ? new Date(Number(v.create_time) * 1000).toISOString() : null,
    comments: typeof v.comments === "number" ? v.comments : null,
  }));
}

/** Parse one comment from /business/comment/list/ (exported for tests). */
export function parseTikTokComment(c: Record<string, any>, videoId: string): SocialComment {
  return {
    id: String(c.comment_id),
    postId: String(c.video_id ?? videoId),
    // A sticker comment has no words. Give it a label so any-word campaigns answer it.
    text: String(c.text ?? "").trim() ? String(c.text) : "[Sticker]",
    authorId: String(c.unique_identifier ?? c.user_id ?? c.username ?? c.comment_id),
    authorName: c.username ? String(c.username) : (c.display_name ?? null),
    createdAt: new Date(Number(c.create_time ?? 0) * 1000),
    isOwn: c.owner === true,
    ownerReplied: false,
    hidden: c.status === "HIDDEN",
  };
}

export async function listTikTokComments(
  accessToken: string,
  businessId: string,
  videoId: string
): Promise<SocialComment[]> {
  const data = await callTool(accessToken, "account_user_comment_list_get", {
    business_id: businessId,
    video_id: videoId,
    status: "PUBLIC",
    sort_field: "create_time",
    sort_order: "desc",
    max_count: 30,
  });
  return ((data.comments as any[]) ?? []).map((c) => parseTikTokComment(c, videoId));
}

export async function replyToTikTokComment(
  accessToken: string,
  businessId: string,
  videoId: string,
  commentId: string,
  text: string
): Promise<string> {
  const data = await callTool(accessToken, "account_user_comment_reply_create", {
    business_id: businessId,
    video_id: videoId,
    comment_id: commentId,
    text,
  });
  return String(data.comment_id ?? "");
}

export async function likeTikTokComment(
  accessToken: string,
  businessId: string,
  videoId: string,
  commentId: string
): Promise<void> {
  await callTool(accessToken, "account_user_comment_like_update", {
    business_id: businessId,
    video_id: videoId,
    comment_id: commentId,
    action: "LIKE",
  });
}
