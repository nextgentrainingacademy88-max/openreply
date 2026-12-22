import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findAccount: vi.fn(),
  findAutomation: vi.fn(),
  createCampaign: vi.fn(),
  listSocialPosts: vi.fn(),
}));
vi.mock("@/lib/db/client", () => ({
  prisma: {
    instagramAccount: { findFirst: mocks.findAccount },
    automation: { findFirst: mocks.findAutomation },
  },
}));
vi.mock("@/lib/automations/service", () => ({ createCampaign: mocks.createCampaign }));
vi.mock("../lib/social/accounts", () => ({
  getFreshAccessToken: async () => "token",
  listSocialPosts: mocks.listSocialPosts,
}));

const NOW = new Date("2026-12-22T05:10:00Z");
const post = {
  id: "p1",
  caption: "Girls\u2019 night. A 3D story,\nevery second made with AI. #ai",
  permalink: "https://example.com/p1",
  timestamp: "2026-12-22T05:07:10+0000",
  comments: 0,
};

function writeSchedule(entry: Record<string, unknown> = {}, until = "2026-12-29T23:59:00+08:00") {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "sched-")), "s.json");
  writeFileSync(
    file,
    JSON.stringify({
      until,
      lineSets: { guide: ["Here {username}: {link}"] },
      entries: [
        {
          key: "k1",
          platform: "THREADS",
          username: "me",
          notBefore: "2026-12-22T12:37:00+08:00",
          captionStart: "Girls' night. A 3D story, every second",
          name: "Girls night, Threads",
          link: "https://example.com/guide",
          lines: "guide",
          ...entry,
        },
      ],
    })
  );
  process.env.SOCIAL_SCHEDULED_FILE = file;
}

// A fresh module per test, because settled entries are remembered in memory.
async function run(now = NOW) {
  vi.resetModules();
  const mod = await import("../lib/social/scheduled");
  await mod.createScheduledCampaigns(now);
  return mod;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findAccount.mockResolvedValue({ id: "acc", workspaceId: "w1" });
  mocks.findAutomation.mockResolvedValue(null);
  mocks.listSocialPosts.mockResolvedValue([post]);
  mocks.createCampaign.mockResolvedValue({ ok: true, status: 201, data: { id: "c1" } });
});

describe("scheduled campaigns", () => {
  it("creates one live any-comment campaign on the matching post, then stops looking", async () => {
    writeSchedule();
    const mod = await run();
    await mod.createScheduledCampaigns(NOW);
    expect(mocks.createCampaign).toHaveBeenCalledTimes(1);
    expect(mocks.listSocialPosts).toHaveBeenCalledTimes(1);
    expect(mocks.createCampaign).toHaveBeenCalledWith(
      "w1",
      expect.objectContaining({
        instagramAccountId: "acc",
        postId: "p1",
        matchAnyWord: true,
        isActive: true,
        trackedDestinationUrl: "https://example.com/guide",
        publicReplyMessages: ["Here {username}: {link}"],
      })
    );
  });

  it("never makes a second campaign for a post, even a paused one", async () => {
    writeSchedule();
    mocks.findAutomation.mockResolvedValue({ id: "old" });
    await run();
    expect(mocks.createCampaign).not.toHaveBeenCalled();
  });

  it("leaves an older post with the same caption alone", async () => {
    writeSchedule();
    mocks.listSocialPosts.mockResolvedValue([{ ...post, timestamp: "2026-12-21T05:07:10+0000" }]);
    await run();
    expect(mocks.createCampaign).not.toHaveBeenCalled();
  });

  it("ignores a different caption", async () => {
    writeSchedule();
    mocks.listSocialPosts.mockResolvedValue([{ ...post, caption: "Something else entirely today" }]);
    await run();
    expect(mocks.createCampaign).not.toHaveBeenCalled();
  });

  it("makes no call before the slot, after the end date, or for a disabled entry", async () => {
    writeSchedule();
    await run(new Date("2026-12-22T04:00:00Z"));
    await run(new Date("2026-12-29T16:00:00Z"));
    writeSchedule({ enabled: false });
    await run();
    expect(mocks.listSocialPosts).not.toHaveBeenCalled();
  });

  it("tries again on the next pass when creating fails", async () => {
    writeSchedule();
    mocks.createCampaign.mockResolvedValueOnce({ ok: false, status: 400, error: "nope" });
    const mod = await run();
    await mod.createScheduledCampaigns(NOW);
    expect(mocks.createCampaign).toHaveBeenCalledTimes(2);
  });

  it("rejects a caption start too short to be safe", async () => {
    writeSchedule({ captionStart: "Hi" });
    await expect(run()).rejects.toThrow();
  });
});
