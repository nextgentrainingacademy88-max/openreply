/**
 * Campaigns prepared ahead for YouTube / Threads / TikTok posts that are still
 * scheduled (docs/social-replies.md, "Scheduled posts").
 *
 * A post has no id until it is live, so its campaign cannot be made in advance.
 * Instead a private JSON file lists each coming post (how its caption starts,
 * the link and the reply lines). On every worker pass, before the comment sweep,
 * the entries whose time has come are matched against the account's newest posts
 * and the campaign is created on the matching one.
 *
 * - SOCIAL_SCHEDULED_FILE names the file. Not set = the feature is off.
 * - The file is read on every pass, so entries can be fixed or switched off
 *   ("enabled": false) without a deploy.
 * - Nothing happens after `until`.
 * - A post that already has a campaign, live or paused, never gets another one.
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { createCampaign } from "@/lib/automations/service";
import { prisma } from "@/lib/db/client";
import { getFreshAccessToken, listSocialPosts } from "./accounts";
import type { SocialPost } from "./types";

const MIN_CAPTION_CHARS = 12;
const POSTS_TO_CHECK = 20;

const entrySchema = z.object({
  key: z.string().min(1),
  platform: z.enum(["YOUTUBE", "THREADS", "TIKTOK"]),
  username: z.string().min(1),
  /** The post must have gone live at or after this moment. */
  notBefore: z.coerce.date(),
  captionStart: z
    .string()
    .refine((s) => normalizeCaption(s).length >= MIN_CAPTION_CHARS, "captionStart is too short to be safe"),
  name: z.string().min(1).max(100),
  link: z.url(),
  lines: z.string().min(1),
  enabled: z.boolean().default(true),
});

export const scheduledFileSchema = z
  .object({
    until: z.coerce.date(),
    lineSets: z.record(z.string(), z.array(z.string().min(1)).min(1)),
    entries: z.array(entrySchema),
  })
  .refine((f) => f.entries.every((e) => f.lineSets[e.lines]), "an entry names a line set that does not exist")
  .refine((f) => new Set(f.entries.map((e) => e.key)).size === f.entries.length, "entry keys must be unique");

export type ScheduledFile = z.infer<typeof scheduledFileSchema>;
export type ScheduledEntry = ScheduledFile["entries"][number];

/** Letters and digits only, so quote styles, emoji and line breaks never matter. */
export function normalizeCaption(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The live post an entry was written for, or null (pure, tested). */
export function findScheduledPost(entry: ScheduledEntry, posts: SocialPost[], until: Date): SocialPost | null {
  const start = normalizeCaption(entry.captionStart);
  for (const post of posts) {
    if (!post.caption || !post.timestamp) continue;
    const at = new Date(post.timestamp).getTime();
    if (!Number.isFinite(at) || at < entry.notBefore.getTime() || at > until.getTime()) continue;
    if (normalizeCaption(post.caption).startsWith(start)) return post;
  }
  return null;
}

// Entries already settled since boot, so a quiet week costs no API calls.
const settled = new Set<string>();

export async function createScheduledCampaigns(now = new Date()): Promise<void> {
  const path = process.env.SOCIAL_SCHEDULED_FILE;
  if (!path) return;
  const file = scheduledFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
  if (now.getTime() > file.until.getTime()) return;

  const due = file.entries.filter((e) => e.enabled && !settled.has(e.key) && e.notBefore <= now);
  const groups = new Map<string, ScheduledEntry[]>();
  for (const e of due) {
    const id = `${e.platform} @${e.username}`;
    groups.set(id, [...(groups.get(id) ?? []), e]);
  }

  for (const [label, entries] of groups) {
    try {
      const account = await prisma.instagramAccount.findFirst({
        where: { platform: entries[0].platform, username: entries[0].username },
      });
      if (!account) {
        console.error(`[Scheduled] ${label} is not connected`);
        continue;
      }
      const posts = await listSocialPosts(account, POSTS_TO_CHECK, await getFreshAccessToken(account));
      for (const entry of entries) {
        const post = findScheduledPost(entry, posts, file.until);
        if (!post) continue;
        const existing = await prisma.automation.findFirst({
          where: { instagramAccountId: account.id, postId: post.id },
          select: { id: true },
        });
        if (existing) {
          settled.add(entry.key);
          continue;
        }
        const result = await createCampaign(account.workspaceId, {
          name: entry.name,
          instagramAccountId: account.id,
          postId: post.id,
          postUrl: post.permalink || null,
          keywords: [],
          matchAnyWord: true,
          likeComment: true,
          publicReplyEnabled: true,
          publicReplyMessages: file.lineSets[entry.lines],
          trackedDestinationUrl: entry.link,
          isActive: true,
        });
        if (result.ok) {
          settled.add(entry.key);
          console.log(`[Scheduled] ${label}: campaign ${result.data.id} made for post ${post.id} (${entry.name})`);
        } else {
          console.error(`[Scheduled] ${label} ${entry.key}: ${result.error}`, JSON.stringify(result.details ?? ""));
        }
      }
    } catch (error) {
      console.error(`[Scheduled] ${label}:`, error instanceof Error ? error.message.slice(0, 500) : "Unknown error");
    }
  }
}
