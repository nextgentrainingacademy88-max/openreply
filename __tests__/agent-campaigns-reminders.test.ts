import { describe, it, expect, vi } from "vitest";

const { mockList } = vi.hoisted(() => ({ mockList: vi.fn() }));

vi.mock("@/lib/agent-auth", () => ({
  getAgentContext: vi.fn().mockResolvedValue({ workspaceId: "ws_1" }),
}));
vi.mock("@/lib/automations/service", () => ({
  listCampaigns: mockList,
  createCampaign: vi.fn(),
  updateCampaign: vi.fn(),
}));

import { GET } from "../app/api/agent/campaigns/route";

describe("agent campaigns API: reminder fields", () => {
  it("returns the reminder settings, the opening DM and reminder analytics", async () => {
    mockList.mockResolvedValue([
      {
        id: "auto_1",
        name: "Girls Night",
        isActive: true,
        instagramAccount: { username: "acct" },
        postId: null,
        postUrl: null,
        matchAnyPost: true,
        pendingNextReel: false,
        keywords: ["LINK"],
        matchAnyWord: false,
        dmMessage: "hi",
        openingDmEnabled: true,
        openingDmMessage: "opener",
        openingDmButtonLabel: "Go",
        publicReplyMessages: [],
        likeComment: true,
        requireFollow: true,
        followReminderEnabled: true,
        followReminderMessage: null,
        followReminderDelayMinutes: 180,
        linkReminderEnabled: true,
        linkReminderMessage: "custom",
        linkReminderDelayMinutes: 1200,
        itemName: "the Santa preset",
        trackedLinks: [{ destinationUrl: "https://example.com/x" }],
        reportUrl: null,
        analytics: {
          reminders: { followSent: 1, linkSent: 2, opened: 3, openedAfterReminder: 1 },
        },
        createdAt: new Date("2026-12-10T00:00:00Z"),
      },
    ]);

    const response = await GET({
      nextUrl: new URL("https://openreply.test/api/agent/campaigns"),
    } as Parameters<typeof GET>[0]);
    const body = await response.json();

    expect(body.data[0]).toMatchObject({
      openingDmEnabled: true,
      openingDmMessage: "opener",
      openingDmButtonLabel: "Go",
      followReminderEnabled: true,
      followReminderDelayMinutes: 180,
      linkReminderEnabled: true,
      linkReminderMessage: "custom",
      linkReminderDelayMinutes: 1200,
      itemName: "the Santa preset",
      analytics: { reminders: { followSent: 1, linkSent: 2, opened: 3, openedAfterReminder: 1 } },
    });
  });
});
