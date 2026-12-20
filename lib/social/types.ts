/**
 * Shared shapes for the public-reply platforms (docs/social-replies.md):
 * YouTube, Threads and TikTok. None of them has a DM API we can use, so a
 * campaign on these accounts likes the comment (TikTok only) and posts a
 * public reply that carries the campaign's link or offer.
 */

export type SocialPlatform = "YOUTUBE" | "THREADS" | "TIKTOK";

export const SOCIAL_PLATFORMS: readonly SocialPlatform[] = [
  "YOUTUBE",
  "THREADS",
  "TIKTOK",
] as const;

export function isSocialPlatform(value: string | null | undefined): value is SocialPlatform {
  return value === "YOUTUBE" || value === "THREADS" || value === "TIKTOK";
}

/** Longest public reply each platform accepts (Threads 500; TikTok reply/create 1,200; YouTube 10,000). */
export const SOCIAL_REPLY_MAX_CHARS: Record<SocialPlatform, number> = {
  YOUTUBE: 10000,
  THREADS: 500,
  TIKTOK: 1200,
};

/** Prefix stored in InstagramAccount.instagramId so ids never collide across platforms. */
export const SOCIAL_ID_PREFIX: Record<SocialPlatform, string> = {
  YOUTUBE: "yt:",
  THREADS: "threads:",
  TIKTOK: "tiktok:",
};

export function toStoredAccountId(platform: SocialPlatform, rawId: string): string {
  return `${SOCIAL_ID_PREFIX[platform]}${rawId}`;
}

export function fromStoredAccountId(platform: SocialPlatform, storedId: string): string {
  const prefix = SOCIAL_ID_PREFIX[platform];
  return storedId.startsWith(prefix) ? storedId.slice(prefix.length) : storedId;
}

/** One comment as the sweep sees it, whatever the platform. */
export interface SocialComment {
  id: string;
  postId: string;
  text: string;
  authorId: string;
  authorName: string | null;
  createdAt: Date;
  /** Written by the connected account itself. */
  isOwn: boolean;
  /** The connected account already replied to it (where the platform tells us). */
  ownerReplied: boolean;
  /** Hidden / held comments are never answered. */
  hidden: boolean;
}

export interface SocialPost {
  id: string;
  caption: string | null;
  permalink: string | null;
  timestamp: string | null;
  comments: number | null;
}

export interface TokenSet {
  /** TikTok: the account's open_id when the token response carries one. */
  openId?: string | null;
  accessToken: string;
  accessTokenExpiresAt: Date | null;
  refreshToken: string | null;
  refreshTokenExpiresAt: Date | null;
}

export class SocialApiError extends Error {
  constructor(
    message: string,
    readonly platform: SocialPlatform,
    readonly status: number | null = null,
    /** True when the stored login no longer works and the owner must reconnect. */
    readonly authFailed = false,
    /** True when the platform rejected the request, so nothing was posted. */
    readonly rejected = status !== null && status >= 400 && status < 500
  ) {
    super(message);
    this.name = "SocialApiError";
  }
}

export async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

/** Short, secret-free description of an API error body for logs. */
export function describeErrorBody(body: unknown): string {
  if (!body || typeof body !== "object") return String(body ?? "");
  const b = body as Record<string, unknown>;
  const err = b.error;
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    return String(e.message ?? e.error_user_msg ?? JSON.stringify(e)).slice(0, 300);
  }
  if (typeof err === "string") {
    return `${err}${b.error_description ? `: ${String(b.error_description)}` : ""}`.slice(0, 300);
  }
  if (b.message) return String(b.message).slice(0, 300);
  return JSON.stringify(b).slice(0, 300);
}
