/**
 * Connect a YouTube channel, Threads profile or TikTok account
 * (docs/social-replies.md). The workspace owner opens
 *   /api/social/<platform>/connect
 * while logged in to the dashboard, signs in on the platform, and lands back on
 *   /api/social/<platform>/callback
 * which stores the account with encrypted tokens. Same state signing and
 * membership checks as the Instagram connect flow.
 */

import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { createOAuthState, decryptToken, encryptToken, verifyOAuthState } from "@/lib/meta/oauth";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";
import { upsertSocialAccount } from "./accounts";
import * as youtube from "./youtube";
import * as threads from "./threads";
import * as tiktok from "./tiktok";
import type { SocialPlatform, TokenSet } from "./types";

const SLUG: Record<SocialPlatform, string> = {
  YOUTUBE: "youtube",
  THREADS: "threads",
  TIKTOK: "tiktok",
};
const REQUIRED_ENV: Record<SocialPlatform, readonly string[]> = {
  YOUTUBE: youtube.YOUTUBE_OAUTH_ENV,
  THREADS: threads.THREADS_OAUTH_ENV,
  TIKTOK: tiktok.TIKTOK_OAUTH_ENV,
};
const PKCE_COOKIE = "or_tiktok_pkce";

export function socialRedirectUri(platform: SocialPlatform): string {
  return `${getBaseUrl()}/api/social/${SLUG[platform]}/callback`;
}

function settings(platform: SocialPlatform, result: string, extra = ""): NextResponse {
  return NextResponse.redirect(
    `${getBaseUrl()}/settings?${SLUG[platform]}=${result}${extra}`
  );
}

export async function handleSocialConnect(platform: SocialPlatform): Promise<NextResponse> {
  const context = await getCurrentWorkspaceContext();
  if (!context) return NextResponse.redirect(`${getBaseUrl()}/login`);
  if (!canManageWorkspace(context.role)) return settings(platform, "forbidden");

  const missing = [...REQUIRED_ENV[platform], "ENCRYPTION_KEY", "NEXTAUTH_SECRET"].filter(
    (name) => !process.env[name]
  );
  if (missing.length > 0) {
    return settings(platform, "misconfigured", `&missing=${encodeURIComponent(missing.join(","))}`);
  }

  const state = createOAuthState(context.workspaceId);
  const redirectUri = socialRedirectUri(platform);

  if (platform === "YOUTUBE") {
    return NextResponse.redirect(youtube.getYouTubeAuthorizationUrl(redirectUri, state));
  }
  if (platform === "THREADS") {
    return NextResponse.redirect(threads.getThreadsAuthorizationUrl(redirectUri, state));
  }

  // TikTok: PKCE. The verifier stays with the browser in an encrypted,
  // short-lived, httpOnly cookie scoped to the callback path.
  const pkce = tiktok.createPkcePair();
  const response = NextResponse.redirect(
    tiktok.getTikTokAuthorizationUrl(redirectUri, state, pkce.challenge)
  );
  response.cookies.set(PKCE_COOKIE, encryptToken(pkce.verifier), {
    httpOnly: true,
    secure: getBaseUrl().startsWith("https://"),
    sameSite: "lax",
    path: "/api/social/tiktok",
    maxAge: 600,
  });
  return response;
}

export async function handleSocialCallback(
  platform: SocialPlatform,
  request: NextRequest
): Promise<NextResponse> {
  const params = request.nextUrl.searchParams;
  if (params.get("error")) return settings(platform, "denied");

  const code = params.get("code");
  const state = verifyOAuthState(params.get("state"));
  if (!code || !state) return settings(platform, "invalid");

  const session = await auth();
  if (!session?.user?.id) return NextResponse.redirect(`${getBaseUrl()}/login`);
  const membership = await prisma.workspaceMember.findFirst({
    where: { workspaceId: state.workspaceId, userId: session.user.id },
  });
  if (!membership || !canManageWorkspace(membership.role)) return settings(platform, "forbidden");

  const redirectUri = socialRedirectUri(platform);
  try {
    let rawId: string;
    let username: string;
    let name: string | null;
    let tokens: TokenSet;

    if (platform === "YOUTUBE") {
      tokens = await youtube.exchangeYouTubeCode(code, redirectUri);
      if (!tokens.refreshToken) throw new Error("Google sent no refresh token");
      const channel = await youtube.getMyYouTubeChannel(tokens.accessToken);
      rawId = channel.id;
      username = (channel.handle ?? channel.title).replace(/^@/, "");
      name = channel.title;
    } else if (platform === "THREADS") {
      const result = await threads.exchangeThreadsCode(code, redirectUri);
      tokens = result;
      const profile = await threads.getThreadsProfile(result.accessToken);
      rawId = profile.id || result.userId;
      username = profile.username;
      name = profile.name;
    } else {
      const cookie = request.cookies.get(PKCE_COOKIE)?.value;
      if (!cookie) return settings(platform, "invalid");
      tokens = await tiktok.exchangeTikTokCode(code, decryptToken(cookie), redirectUri);
      const account = await tiktok.getTikTokAccount(tokens.accessToken, tokens.openId);
      rawId = account.id;
      username = account.username || account.id;
      name = account.displayName;
    }

    const saved = await upsertSocialAccount({
      workspaceId: state.workspaceId,
      platform,
      rawId,
      username,
      name,
      tokens,
    });
    if (!saved.ok) return settings(platform, "already_connected");

    const response = settings(platform, "connected");
    if (platform === "TIKTOK") response.cookies.delete({ name: PKCE_COOKIE, path: "/api/social/tiktok" });
    return response;
  } catch (error) {
    console.error(`[Social connect] ${platform} failed:`, (error as Error).message);
    return settings(platform, "error");
  }
}
