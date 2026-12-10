import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    trackedLink: {
      findUnique: vi.fn(),
    },
    linkClick: {
      create: vi.fn(),
    },
    dmRecipient: {
      updateMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

import { GET } from "../app/r/[slug]/route";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("tracked link redirect route", () => {
  it("logs a workspace-isolated click and redirects to the destination", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue({
      id: "link_123",
      workspaceId: "workspace_123",
      automationId: "automation_123",
      destinationUrl: "https://example.com/offer",
      automation: {
        instagramAccountId: "instagram_account_123",
      },
    });
    mockPrisma.linkClick.create.mockResolvedValue({});

    const response = await GET(
      new Request("https://manychat-alternative.com/r/abc123", {
        headers: {
          "user-agent": "vitest",
          referer: "https://instagram.com/",
          "x-forwarded-for": "203.0.113.10",
        },
      }) as Parameters<typeof GET>[0],
      { params: Promise.resolve({ slug: "abc123" }) }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/offer");
    expect(mockPrisma.trackedLink.findUnique).toHaveBeenCalledWith({
      where: { slug: "abc123" },
      select: expect.any(Object),
    });
    expect(mockPrisma.linkClick.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: "workspace_123",
        automationId: "automation_123",
        instagramAccountId: "instagram_account_123",
        trackedLinkId: "link_123",
        userAgent: "vitest",
        referrer: "https://instagram.com/",
      }),
    });
  });

  it("redirects unknown slugs to the homepage without logging a click", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue(null);

    const response = await GET(
      new Request("https://manychat-alternative.com/r/missing") as Parameters<
        typeof GET
      >[0],
      { params: Promise.resolve({ slug: "missing" }) }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://manychat-alternative.com/");
    expect(mockPrisma.linkClick.create).not.toHaveBeenCalled();
  });
});

describe("tracked link redirect: per-person click tokens", () => {
  const TOKEN = "recipient_token_aaaa1111";
  const link = {
    id: "link_123",
    workspaceId: "workspace_123",
    automationId: "automation_123",
    destinationUrl: "https://example.com/offer",
    automation: { instagramAccountId: "instagram_account_123" },
  };

  function call(url: string, userAgent: string | null = "Mozilla/5.0 (iPhone) Instagram 300", method = "GET") {
    return GET(
      new Request(url, {
        method,
        headers: userAgent ? { "user-agent": userAgent } : {},
      }) as Parameters<typeof GET>[0],
      { params: Promise.resolve({ slug: "abc123" }) }
    );
  }

  beforeEach(() => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue(link);
    mockPrisma.linkClick.create.mockResolvedValue({});
    mockPrisma.dmRecipient.updateMany.mockResolvedValue({ count: 1 });
  });

  it("marks the person as having opened the link, first open only, and never forwards the token", async () => {
    const response = await call(`https://openreply.test/r/abc123?u=${TOKEN}`);

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/offer");
    expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.dmRecipient.updateMany).toHaveBeenCalledWith({
      where: { clickToken: TOKEN, automationId: "automation_123", linkClickedAt: null },
      data: { linkClickedAt: expect.any(Date), linkReminderDueAt: null },
    });
  });

  it("only matches tokens of this link's own campaign", async () => {
    await call(`https://openreply.test/r/abc123?u=${TOKEN}`);
    const where = mockPrisma.dmRecipient.updateMany.mock.calls[0][0].where;
    expect(where.automationId).toBe(link.automationId);
  });

  it("ignores an unknown token (no match, still redirects)", async () => {
    mockPrisma.dmRecipient.updateMany.mockResolvedValue({ count: 0 });
    const response = await call(`https://openreply.test/r/abc123?u=${TOKEN}`);
    expect(response.status).toBe(302);
  });

  it("ignores junk tokens without touching the database", async () => {
    await call("https://openreply.test/r/abc123?u=short");
    await call("https://openreply.test/r/abc123?u=%27%3B%20drop");
    expect(mockPrisma.dmRecipient.updateMany).not.toHaveBeenCalled();
  });

  it("does not count link-preview crawlers, but still logs the hit and redirects", async () => {
    for (const ua of [
      "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
      "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
      "Facebot",
      null,
    ]) {
      const response = await call(`https://openreply.test/r/abc123?u=${TOKEN}`, ua);
      expect(response.status).toBe(302);
    }
    expect(mockPrisma.dmRecipient.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(4);
  });

  it("does not count a HEAD request", async () => {
    await call(`https://openreply.test/r/abc123?u=${TOKEN}`, "Mozilla/5.0", "HEAD");
    expect(mockPrisma.dmRecipient.updateMany).not.toHaveBeenCalled();
  });

  it("still redirects when the open cannot be recorded", async () => {
    mockPrisma.dmRecipient.updateMany.mockRejectedValue(new Error("db down"));
    const response = await call(`https://openreply.test/r/abc123?u=${TOKEN}`);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/offer");
  });

  it("still redirects when the click itself cannot be logged", async () => {
    mockPrisma.linkClick.create.mockRejectedValue(new Error("db down"));
    const response = await call("https://openreply.test/r/abc123");
    expect(response.status).toBe(302);
  });

  it("leaves a plain link without a token exactly as before", async () => {
    await call("https://openreply.test/r/abc123");
    expect(mockPrisma.dmRecipient.updateMany).not.toHaveBeenCalled();
  });
});
