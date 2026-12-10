import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    workspace: { findUnique: vi.fn() },
    instagramAccount: { findFirst: vi.fn() },
    automation: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
    trackedLink: {
      count: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    dmLog: { groupBy: vi.fn() },
    linkClick: { groupBy: vi.fn() },
    campaignFollow: { groupBy: vi.fn() },
    dmRecipient: { groupBy: vi.fn(), findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

import {
  createAutomationSchema,
  createCampaign,
  listCampaigns,
  updateCampaign,
} from "../lib/automations/service";
import {
  effectiveReminders,
  isWindowOpen,
  fitsInWindow,
} from "../lib/reminders/policy";

const base = {
  name: "Girls Night",
  matchAnyPost: true,
  keywords: ["LINK"],
  dmMessage: "Here's the guide {link}",
};

function setAccount(platform: "INSTAGRAM" | "FACEBOOK") {
  mockPrisma.workspace.findUnique.mockResolvedValue({ id: "ws_1" });
  mockPrisma.instagramAccount.findFirst.mockResolvedValue({ id: "acct_1", platform });
}

function createdData() {
  return mockPrisma.automation.create.mock.calls[0][0].data;
}

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.automation.create.mockResolvedValue({ id: "auto_1" });
  setAccount("INSTAGRAM");
});

describe("reminder defaults on create (callers that send no reminder fields)", () => {
  it("parses a body without any reminder field", () => {
    const parsed = createAutomationSchema.safeParse({ ...base, trackedDestinationUrl: "https://a.co" });
    expect(parsed.success).toBe(true);
  });

  it("Instagram + link + follow gate: both reminders default on", async () => {
    await createCampaign("ws_1", {
      ...base,
      requireFollow: true,
      trackedDestinationUrl: "https://example.com/x",
    });
    expect(createdData()).toMatchObject({
      followReminderEnabled: true,
      linkReminderEnabled: true,
    });
  });

  it("Instagram + link, no follow gate: only the link reminder", async () => {
    await createCampaign("ws_1", { ...base, trackedDestinationUrl: "https://example.com/x" });
    expect(createdData()).toMatchObject({
      followReminderEnabled: false,
      linkReminderEnabled: true,
    });
  });

  it("Facebook Page: both default off, even with a link and a follow gate", async () => {
    setAccount("FACEBOOK");
    await createCampaign("ws_1", {
      ...base,
      requireFollow: true,
      trackedDestinationUrl: "https://example.com/x",
    });
    expect(createdData()).toMatchObject({
      followReminderEnabled: false,
      linkReminderEnabled: false,
    });
  });

  it("no tracked link: both default off, and the link reminder stays false even when asked for", async () => {
    await createCampaign("ws_1", { ...base, requireFollow: true, linkReminderEnabled: true });
    expect(createdData()).toMatchObject({
      followReminderEnabled: false,
      linkReminderEnabled: false,
    });
  });

  it("no tracked link: an explicit follow reminder still works", async () => {
    await createCampaign("ws_1", { ...base, requireFollow: true, followReminderEnabled: true });
    expect(createdData()).toMatchObject({
      followReminderEnabled: true,
      linkReminderEnabled: false,
    });
  });

  it("explicit false wins", async () => {
    await createCampaign("ws_1", {
      ...base,
      requireFollow: true,
      trackedDestinationUrl: "https://example.com/x",
      followReminderEnabled: false,
      linkReminderEnabled: false,
    });
    expect(createdData()).toMatchObject({
      followReminderEnabled: false,
      linkReminderEnabled: false,
    });
  });

  it("explicit true on a Facebook Page link works, the follow reminder never does", async () => {
    setAccount("FACEBOOK");
    await createCampaign("ws_1", {
      ...base,
      trackedDestinationUrl: "https://example.com/x",
      linkReminderEnabled: true,
      followReminderEnabled: true,
    });
    expect(createdData()).toMatchObject({
      followReminderEnabled: false,
      linkReminderEnabled: true,
    });
  });

  it("the follow reminder cannot be on without the follow gate", async () => {
    await createCampaign("ws_1", {
      ...base,
      trackedDestinationUrl: "https://example.com/x",
      followReminderEnabled: true,
    });
    expect(createdData().followReminderEnabled).toBe(false);
  });

  it("stores wording, delay and item name; keeps schema defaults when not given", async () => {
    await createCampaign("ws_1", {
      ...base,
      trackedDestinationUrl: "https://example.com/x",
      linkReminderMessage: "  Hey {username}  ",
      linkReminderDelayMinutes: 600,
      itemName: " the Santa preset ",
    });
    const data = createdData();
    expect(data.linkReminderMessage).toBe("Hey {username}");
    expect(data.linkReminderDelayMinutes).toBe(600);
    expect(data.itemName).toBe("the Santa preset");
    expect("followReminderDelayMinutes" in data).toBe(false);
  });

  it("rejects delays outside 5 to 1380 minutes", async () => {
    for (const bad of [4, 1381, 1.5]) {
      const result = await createCampaign("ws_1", {
        ...base,
        linkReminderDelayMinutes: bad,
      });
      expect(result.ok).toBe(false);
    }
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });
});

describe("reminder flags stay consistent on update", () => {
  function existing(overrides: Record<string, unknown> = {}) {
    return {
      id: "auto_1",
      requireFollow: true,
      followReminderEnabled: true,
      linkReminderEnabled: true,
      instagramAccount: { platform: "INSTAGRAM" },
      ...overrides,
    };
  }

  beforeEach(() => {
    mockPrisma.automation.update.mockResolvedValue({ id: "auto_1" });
    mockPrisma.trackedLink.findFirst.mockResolvedValue({ id: "link_1" });
    mockPrisma.trackedLink.findMany.mockResolvedValue([{ id: "link_1" }]);
    mockPrisma.trackedLink.count.mockResolvedValue(1);
    mockPrisma.trackedLink.delete.mockResolvedValue({});
  });

  function updatedData() {
    return mockPrisma.automation.update.mock.calls[0][0].data;
  }

  it("turns the link reminder off when the link is removed", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(existing());
    await updateCampaign("ws_1", "auto_1", { trackedDestinationUrl: "" });
    expect(updatedData()).toMatchObject({
      linkReminderEnabled: false,
      linkReminderMessage: null,
    });
  });

  it("turns the follow reminder off when the follow gate is switched off", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(existing());
    await updateCampaign("ws_1", "auto_1", { requireFollow: false });
    expect(updatedData().followReminderEnabled).toBe(false);
    expect(updatedData().linkReminderEnabled).toBeUndefined();
  });

  it("does not touch the flags on an unrelated edit", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(existing());
    await updateCampaign("ws_1", "auto_1", { name: "Renamed" });
    expect(updatedData().followReminderEnabled).toBeUndefined();
    expect(updatedData().linkReminderEnabled).toBeUndefined();
  });

  it("refuses to switch the link reminder on when there is no link", async () => {
    mockPrisma.trackedLink.count.mockResolvedValue(0);
    mockPrisma.automation.findFirst.mockResolvedValue(
      existing({ linkReminderEnabled: false })
    );
    await updateCampaign("ws_1", "auto_1", { linkReminderEnabled: true });
    expect(updatedData().linkReminderEnabled).toBe(false);
  });

  it("allows it when the same update adds the link", async () => {
    mockPrisma.trackedLink.count.mockResolvedValue(0);
    mockPrisma.trackedLink.findFirst.mockResolvedValue(null);
    mockPrisma.trackedLink.findMany.mockResolvedValue([]);
    mockPrisma.trackedLink.create.mockResolvedValue({});
    mockPrisma.automation.findFirst.mockResolvedValue(
      existing({ linkReminderEnabled: false })
    );
    await updateCampaign("ws_1", "auto_1", {
      linkReminderEnabled: true,
      trackedDestinationUrl: "https://example.com/x",
    });
    expect(updatedData().linkReminderEnabled).toBe(true);
  });

  it("drops custom wording when a reminder is switched off", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(existing());
    await updateCampaign("ws_1", "auto_1", {
      followReminderEnabled: false,
      followReminderMessage: "custom",
    });
    expect(updatedData()).toMatchObject({
      followReminderEnabled: false,
      followReminderMessage: null,
    });
  });

  it("never turns the follow reminder on for a Facebook Page", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(
      existing({
        instagramAccount: { platform: "FACEBOOK" },
        followReminderEnabled: false,
      })
    );
    await updateCampaign("ws_1", "auto_1", { followReminderEnabled: true });
    expect(updatedData().followReminderEnabled).toBe(false);
  });
});

describe("effective reminders and the window", () => {
  const account = { platform: "INSTAGRAM" as const };

  it("a stored flag only counts when the campaign can send it", () => {
    expect(
      effectiveReminders({
        requireFollow: true,
        followReminderEnabled: true,
        linkReminderEnabled: true,
        instagramAccount: account,
        trackedLinks: [],
      })
    ).toEqual({ follow: true, link: false, any: true });
    expect(
      effectiveReminders({
        requireFollow: false,
        followReminderEnabled: true,
        linkReminderEnabled: false,
        instagramAccount: account,
        trackedLinks: [{}],
      }).any
    ).toBe(false);
  });

  it("the window stops at 23 h 55 m", () => {
    const last = new Date("2026-12-10T00:00:00Z");
    expect(isWindowOpen(last, new Date("2026-12-10T23:54:59Z"))).toBe(true);
    expect(isWindowOpen(last, new Date("2026-12-10T23:55:00Z"))).toBe(false);
    expect(isWindowOpen(null, last)).toBe(false);
    expect(fitsInWindow(last, new Date("2026-12-10T23:00:00Z"))).toBe(true);
    expect(fitsInWindow(last, new Date("2026-12-11T00:00:00Z"))).toBe(false);
  });
});

describe("reminder analytics", () => {
  it("counts reminders sent, opens, and opens after the link reminder", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        id: "auto_1",
        reportShareSlug: "r1",
        instagramAccount: { username: "x", instagramId: "1" },
        trackedLinks: [],
      },
      {
        id: "auto_2",
        reportShareSlug: "r2",
        instagramAccount: { username: "x", instagramId: "1" },
        trackedLinks: [],
      },
    ]);
    mockPrisma.dmLog.groupBy.mockResolvedValue([]);
    mockPrisma.linkClick.groupBy.mockResolvedValue([]);
    mockPrisma.campaignFollow.groupBy.mockResolvedValue([]);
    mockPrisma.dmRecipient.groupBy.mockResolvedValue([
      {
        automationId: "auto_1",
        _count: { followReminderSentAt: 4, linkReminderSentAt: 3, linkClickedAt: 5 },
      },
    ]);
    mockPrisma.dmRecipient.findMany.mockResolvedValue([
      {
        automationId: "auto_1",
        linkReminderSentAt: new Date("2026-12-10T10:00:00Z"),
        linkClickedAt: new Date("2026-12-10T11:00:00Z"),
      },
      {
        automationId: "auto_1",
        linkReminderSentAt: new Date("2026-12-10T10:00:00Z"),
        linkClickedAt: new Date("2026-12-10T09:00:00Z"),
      },
    ]);

    const campaigns = await listCampaigns("ws_1");
    const first = campaigns.find((c) => c.id === "auto_1");
    const second = campaigns.find((c) => c.id === "auto_2");

    expect(first?.analytics.reminders).toEqual({
      followSent: 4,
      linkSent: 3,
      opened: 5,
      openedAfterReminder: 1,
    });
    expect(second?.analytics.reminders).toEqual({
      followSent: 0,
      linkSent: 0,
      opened: 0,
      openedAfterReminder: 0,
    });
  });
});
