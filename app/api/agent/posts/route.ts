import { NextRequest, NextResponse } from "next/server";
import { getAgentContext } from "@/lib/agent-auth";
import { getWorkspaceInstagramAccount } from "@/lib/instagram-accounts";
import { getPagePosts, getUserMedia } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { listSocialPosts } from "@/lib/social/accounts";
import { isSocialPlatform } from "@/lib/social/types";

export const runtime = "nodejs";

/**
 * Recent posts and reels, newest first, so the agent can choose the `postId`
 * a campaign listens on. `?limit=` is 1-50 (default 10).
 */
export async function GET(request: NextRequest) {
  const agent = await getAgentContext(request);
  if (!agent) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const account = await getWorkspaceInstagramAccount(
    agent.workspaceId,
    request.nextUrl.searchParams.get("instagramAccountId")
  );
  if (!account) {
    return NextResponse.json(
      { success: false, error: "Instagram account not connected" },
      { status: 400 }
    );
  }

  const parsedLimit = Number.parseInt(
    request.nextUrl.searchParams.get("limit") ?? "10",
    10
  );
  const limit = Number.isFinite(parsedLimit)
    ? Math.min(Math.max(parsedLimit, 1), 50)
    : 10;

  // YouTube / Threads / TikTok (docs/social-replies.md).
  if (isSocialPlatform(account.platform)) {
    try {
      const posts = await listSocialPosts(account, limit);
      return NextResponse.json({
        success: true,
        data: posts.map((post) => ({
          id: post.id,
          caption: post.caption,
          mediaType: "VIDEO",
          productType: null,
          permalink: post.permalink,
          timestamp: post.timestamp,
          likes: null,
          comments: post.comments,
        })),
      });
    } catch (err) {
      console.error(`[Agent Posts] ${account.platform} error:`, (err as Error).message);
      return NextResponse.json(
        { success: false, error: `Failed to fetch ${account.platform} posts: ${(err as Error).message}` },
        { status: 502 }
      );
    }
  }

  try {
    const token = decryptToken(account.accessToken);
    const posts =
      account.platform === "FACEBOOK"
        ? await getPagePosts(token, account.instagramId, limit)
        : await getUserMedia(token, limit);
    return NextResponse.json({
      success: true,
      data: posts.map((post) => ({
        id: post.id,
        caption: post.caption ?? null,
        mediaType: post.media_type,
        productType: post.media_product_type ?? null,
        permalink: post.permalink ?? null,
        timestamp: post.timestamp,
        likes: post.like_count ?? null,
        comments: post.comments_count ?? null,
      })),
    });
  } catch (err) {
    console.error("[Agent Posts] Error:", err);
    return NextResponse.json(
      { success: false, error: "Failed to fetch Instagram posts" },
      { status: 500 }
    );
  }
}
