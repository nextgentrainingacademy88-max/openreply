import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseYouTubeThread } from "../lib/social/youtube";
import { parseThreadsReply, replyToThreadsComment } from "../lib/social/threads";
import {
  parseRpcBody,
  parseTikTokComment,
  unwrapToolResult,
} from "../lib/social/tiktok";
import {
  pickReplyLine,
  selectCandidates,
  type CampaignForSweep,
} from "../lib/social/sweep";
import {
  fromStoredAccountId,
  isSocialPlatform,
  SocialApiError,
  toStoredAccountId,
  type SocialComment,
} from "../lib/social/types";

const NOW = new Date("2026-12-21T12:00:00Z");

function comment(over: Partial<SocialComment> = {}): SocialComment {
  return {
    id: "c1",
    postId: "p1",
    text: "nice video, send it",
    authorId: "u1",
    authorName: "ali",
    createdAt: new Date("2026-12-21T11:00:00Z"),
    isOwn: false,
    ownerReplied: false,
    hidden: false,
    ...over,
  };
}

function campaign(over: Partial<CampaignForSweep> = {}): CampaignForSweep {
  return {
    id: "camp1",
    name: "Test",
    workspaceId: "w1",
    instagramAccountId: "a1",
    postId: "p1",
    matchAnyPost: false,
    matchAnyWord: true,
    keywords: [],
    wholeWordMatch: true,
    likeComment: true,
    publicReplyEnabled: true,
    publicReplyMessages: ["Here you go {username}: {link}"],
    publicReplyMessage: null,
    trackedLinks: [],
    ...over,
  };
}

describe("account ids", () => {
  it("prefixes and strips per platform", () => {
    expect(toStoredAccountId("YOUTUBE", "UCabc")).toBe("yt:UCabc");
    expect(fromStoredAccountId("YOUTUBE", "yt:UCabc")).toBe("UCabc");
    expect(fromStoredAccountId("TIKTOK", "tiktok:open_1")).toBe("open_1");
    expect(isSocialPlatform("THREADS")).toBe(true);
    expect(isSocialPlatform("INSTAGRAM")).toBe(false);
  });
});

describe("YouTube thread parsing", () => {
  const thread = {
    id: "T1",
    snippet: {
      videoId: "vid1",
      topLevelComment: {
        id: "T1",
        snippet: {
          textOriginal: "how do I get this?",
          authorDisplayName: "@someone",
          authorChannelId: { value: "UCviewer" },
          publishedAt: "2026-12-21T10:00:00Z",
        },
      },
    },
    replies: { comments: [{ snippet: { authorChannelId: { value: "UCme" } } }] },
  };

  it("reads the comment and spots an existing owner reply", () => {
    const c = parseYouTubeThread(thread, "UCme");
    expect(c).toMatchObject({
      id: "T1",
      postId: "vid1",
      text: "how do I get this?",
      authorName: "someone",
      isOwn: false,
      ownerReplied: true,
      hidden: false,
    });
  });

  it("marks the channel's own comment", () => {
    expect(parseYouTubeThread(thread, "UCviewer").isOwn).toBe(true);
  });
});

describe("Threads reply parsing", () => {
  it("flags own and hidden replies", () => {
    const own = parseThreadsReply(
      { id: "r1", text: "hi", username: "EdisonChuaOfficial", timestamp: "2026-12-21T10:00:00+0000" },
      "post1",
      "edisonchuaofficial"
    );
    expect(own.isOwn).toBe(true);
    const hidden = parseThreadsReply(
      { id: "r2", text: "spam", username: "x", hide_status: "HIDDEN" },
      "post1",
      "me"
    );
    expect(hidden.hidden).toBe(true);
    const visible = parseThreadsReply(
      { id: "r3", text: "ok", username: "x", hide_status: "NOT_HUSHED" },
      "post1",
      "me"
    );
    expect(visible.hidden).toBe(false);
    expect(visible.authorId).toBe("x");
  });
});

describe("TikTok MCP helpers", () => {
  it("parses a comment from comment/list", () => {
    const c = parseTikTokComment(
      {
        comment_id: "711",
        video_id: "v9",
        text: "link pls",
        unique_identifier: "uid",
        username: "fan1",
        create_time: "1766314800",
        owner: false,
        status: "PUBLIC",
      },
      "v9"
    );
    expect(c).toMatchObject({ id: "711", postId: "v9", authorId: "uid", authorName: "fan1", isOwn: false });
    expect(c.createdAt.toISOString()).toBe("2025-12-21T11:00:00.000Z");
  });

  it.each([undefined, null, "", "  "])("answers a sticker comment with text %j on an any-word campaign only", (text) => {
    const c = parseTikTokComment(
      { comment_id: "712", video_id: "p1", text, username: "fan2", create_time: "1797847200", status: "PUBLIC" },
      "p1"
    );
    expect(c.text).toBe("[Sticker]");
    expect(selectCandidates([c], [campaign()], new Set(), NOW, 72)).toHaveLength(1);
    const keywordOnly = campaign({ matchAnyWord: false, keywords: ["3D"] });
    expect(selectCandidates([c], [keywordOnly], new Set(), NOW, 72)).toHaveLength(0);
    expect(selectCandidates([{ ...c, isOwn: true }], [campaign()], new Set(), NOW, 72)).toHaveLength(0);
  });

  it("reads JSON and event-stream JSON-RPC bodies", () => {
    expect(parseRpcBody("application/json", '{"jsonrpc":"2.0","id":1,"result":{"a":1}}')?.result).toEqual({ a: 1 });
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"b":2}}\n\n';
    expect(parseRpcBody("text/event-stream", sse)?.result).toEqual({ b: 2 });
  });

  it("unwraps the Business API envelope and raises on a non-zero code", () => {
    const ok = { content: [{ type: "text", text: '{"code":0,"message":"OK","data":{"comments":[]}}' }] };
    expect(unwrapToolResult(ok, "t")).toEqual({ comments: [] });
    const bad = { content: [{ type: "text", text: '{"code":40001,"message":"No permission"}' }] };
    expect(() => unwrapToolResult(bad, "t")).toThrow(SocialApiError);
  });
});

describe("selectCandidates", () => {
  it("answers matching, recent, unseen comments oldest first", () => {
    const out = selectCandidates(
      [
        comment({ id: "new", createdAt: new Date("2026-12-21T11:30:00Z") }),
        comment({ id: "old", createdAt: new Date("2026-12-21T09:00:00Z") }),
      ],
      [campaign()],
      new Set(),
      NOW,
      72
    );
    expect(out.map((c) => c.comment.id)).toEqual(["old", "new"]);
  });

  it("skips own, hidden, already answered, processed, stale and empty comments", () => {
    const out = selectCandidates(
      [
        comment({ id: "own", isOwn: true }),
        comment({ id: "hidden", hidden: true }),
        comment({ id: "answered", ownerReplied: true }),
        comment({ id: "done" }),
        comment({ id: "stale", createdAt: new Date("2026-12-10T00:00:00Z") }),
        comment({ id: "empty", text: "  " }),
        comment({ id: "ok" }),
      ],
      [campaign()],
      new Set(["done"]),
      NOW,
      72
    );
    expect(out.map((c) => c.comment.id)).toEqual(["ok"]);
  });

  it("lets a post campaign win over the catch-all and ignores unwatched posts", () => {
    const post = campaign({ id: "post" });
    const all = campaign({ id: "all", postId: null, matchAnyPost: true });
    const out = selectCandidates(
      [comment({ id: "a", postId: "p1" }), comment({ id: "b", postId: "p2" })],
      [all, post],
      new Set(),
      NOW,
      72
    );
    expect(out.find((c) => c.comment.id === "a")?.campaign.id).toBe("post");
    expect(out.find((c) => c.comment.id === "b")?.campaign.id).toBe("all");

    const onlyPost = selectCandidates([comment({ id: "b", postId: "p2" })], [post], new Set(), NOW, 72);
    expect(onlyPost).toEqual([]);
  });

  it("applies keywords when the campaign is not any-word", () => {
    const kw = campaign({ matchAnyWord: false, keywords: ["SKYDIVE"] });
    const out = selectCandidates(
      [comment({ id: "yes", text: "skydive please" }), comment({ id: "no", text: "cool" })],
      [kw],
      new Set(),
      NOW,
      72
    );
    expect(out.map((c) => c.comment.id)).toEqual(["yes"]);
    expect(out[0].matchedKeyword?.toLowerCase()).toBe("skydive");
  });
});

describe("pickReplyLine", () => {
  it("rotates the list and falls back to the single line", () => {
    const c = campaign({ publicReplyMessages: ["a", "b", "c"] });
    expect(pickReplyLine(c, () => 0)).toBe("a");
    expect(pickReplyLine(c, () => 0.99)).toBe("c");
    expect(pickReplyLine(campaign({ publicReplyMessages: [], publicReplyMessage: "x" }))).toBe("x");
    expect(pickReplyLine(campaign({ publicReplyMessages: [], publicReplyMessage: null }))).toBeNull();
  });
});

describe("Threads reply posting", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("creates the reply container then publishes it", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "container1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "reply1" }), { status: 200 }));
    const id = await replyToThreadsComment("tok", "r9", "Here you go https://x.test");
    expect(id).toBe("reply1");
    const [firstUrl, firstInit] = fetchMock.mock.calls[0];
    expect(String(firstUrl)).toContain("/me/threads");
    const body = new URLSearchParams(String(firstInit.body));
    expect(body.get("reply_to_id")).toBe("r9");
    expect(body.get("media_type")).toBe("TEXT");
    const publishBody = new URLSearchParams(String(fetchMock.mock.calls[1][1].body));
    expect(publishBody.get("creation_id")).toBe("container1");
  });

  it("refuses replies over 500 characters", async () => {
    await expect(replyToThreadsComment("tok", "r9", "x".repeat(501))).rejects.toThrow(SocialApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
