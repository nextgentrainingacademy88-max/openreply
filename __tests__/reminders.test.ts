import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockPrisma,
  mockSendPrivateReplyWithButton,
  mockSendPrivateReplyWithLinkButton,
  mockSendPrivateReply,
  mockGetUserFollowStatus,
  mockSendDirectMessageWithButton,
  mockSendDirectMessage,
  mockSendDirectMessageWithLinkButton,
  mockDecryptToken,
  mockMatchKeywords,
  mockReserveDMSlot,
  mockQueueAdd,
  mockReserveWorkspaceDMSend,
  mockReleaseWorkspaceDMReservation,
  mockRecordFollowCheck,
} = vi.hoisted(() => ({
  mockPrisma: {
    automation: { findMany: vi.fn(), findFirst: vi.fn() },
    dmLog: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    dmRecipient: {
      upsert: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    instagramAccount: { findUnique: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  mockSendPrivateReplyWithButton: vi.fn(),
  mockSendPrivateReplyWithLinkButton: vi.fn(),
  mockSendPrivateReply: vi.fn(),
  mockGetUserFollowStatus: vi.fn(),
  mockSendDirectMessageWithButton: vi.fn(),
  mockSendDirectMessage: vi.fn(),
  mockSendDirectMessageWithLinkButton: vi.fn(),
  mockDecryptToken: vi.fn(),
  mockMatchKeywords: vi.fn(),
  mockReserveDMSlot: vi.fn(),
  mockQueueAdd: vi.fn(),
  mockReserveWorkspaceDMSend: vi.fn(),
  mockReleaseWorkspaceDMReservation: vi.fn(),
  mockRecordFollowCheck: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

vi.mock("@/lib/meta/client", () => {
  class MetaApiError extends Error {
    code: number;
    constructor(code: number, _s: unknown, _t: unknown, message: string) {
      super(message);
      this.code = code;
      this.name = "MetaApiError";
    }
  }
  class TokenExpiredError extends MetaApiError {
    constructor(message: string) {
      super(190, undefined, undefined, message);
    }
  }
  class RateLimitError extends MetaApiError {
    constructor(message: string) {
      super(368, undefined, undefined, message);
    }
  }
  return {
    sendPrivateReply: mockSendPrivateReply,
    sendPrivateReplyWithLinkButton: mockSendPrivateReplyWithLinkButton,
    sendPrivateReplyWithButton: mockSendPrivateReplyWithButton,
    getUserFollowStatus: mockGetUserFollowStatus,
    sendDirectMessageWithButton: mockSendDirectMessageWithButton,
    sendDirectMessage: mockSendDirectMessage,
    sendDirectMessageWithLinkButton: mockSendDirectMessageWithLinkButton,
    sendCommentReply: vi.fn(),
    likeComment: vi.fn(),
    likeFacebookComment: vi.fn(),
    MetaApiError,
    TokenExpiredError,
    RateLimitError,
  };
});

vi.mock("@/lib/meta/oauth", () => ({ decryptToken: mockDecryptToken }));
vi.mock("@/lib/utils/keyword-matcher", () => ({ matchKeywords: mockMatchKeywords }));
vi.mock("@/lib/utils/rate-limiter", () => ({ reserveDMSlot: mockReserveDMSlot }));
vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: mockReserveWorkspaceDMSend,
  releaseWorkspaceDMReservation: mockReleaseWorkspaceDMReservation,
}));
vi.mock("@/lib/followers/attribution", () => ({
  recordFollowCheck: mockRecordFollowCheck,
}));
vi.mock("@/lib/ops/worker-health", () => ({ recordWorkerAlert: vi.fn() }));
vi.mock("@/lib/automations/next-reel", () => ({
  bindPendingNextReelsOnComment: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/lib/queue/client", () => ({
  getDMQueue: () => ({ add: mockQueueAdd }),
  getRedisConnection: vi.fn(),
  POSTBACK_JOB_NAME: "process-postback",
  FOLLOWUP_JOB_NAME: "process-followup",
  MESSAGE_JOB_NAME: "process-message",
}));
vi.mock("bullmq", () => {
  function MockWorker(_name: string, processor: unknown) {
    (global as Record<string, unknown>).__dmWorkerProcessor = processor;
    return { on: vi.fn(), close: vi.fn() };
  }
  return { Worker: MockWorker };
});

import { createDMWorker } from "../lib/queue/dm-worker";
import { sweepReminders } from "../lib/reminders/sweep";
import { CAMPAIGN_DEFAULTS } from "../lib/automations/defaults";
import { MetaApiError, RateLimitError } from "@/lib/meta/client";

type Processor = (job: Record<string, unknown>) => Promise<void>;

function getProcessor(): Processor {
  createDMWorker();
  return (global as Record<string, unknown>).__dmWorkerProcessor as Processor;
}

const NOW = new Date("2026-12-10T12:00:00.000Z");
const MIN = 60_000;
const TOKEN = "recipient_token_aaaa1111";
const usagePeriodStart = new Date("2026-12-01T00:00:00.000Z");

function makeAutomation(overrides: Record<string, unknown> = {}) {
  return {
    id: "auto_1",
    workspaceId: "ws_1",
    instagramAccountId: "acct_row_1",
    postId: "media_1",
    keywords: ["LINK"],
    dmMessage:
      "Hey {username}! Here's the full workflow behind the Girls' Night 3D video ⬇️ {link}",
    isActive: true,
    wholeWordMatch: true,
    matchAnyPost: false,
    matchAnyWord: false,
    openingDmEnabled: false,
    openingDmMessage: null,
    openingDmButtonLabel: null,
    linkButtonLabel: "Get it",
    requireFollow: true,
    followPromptMessage: null,
    followPromptButtonLabel: null,
    followUpEnabled: false,
    followUpMessage: null,
    followUpDelayMinutes: 0,
    publicReplyEnabled: false,
    publicReplyMessage: null,
    publicReplyMessages: [],
    likeComment: false,
    dmTriggerEnabled: false,
    followReminderEnabled: true,
    followReminderMessage: null,
    followReminderDelayMinutes: 180,
    linkReminderEnabled: true,
    linkReminderMessage: null,
    linkReminderDelayMinutes: 1200,
    itemName: null,
    instagramAccount: {
      id: "acct_row_1",
      instagramId: "ig_1",
      accessToken: "enc",
      platform: "INSTAGRAM",
    },
    workspace: { id: "ws_1" },
    trackedLinks: [
      { slug: "slug1", label: "Primary campaign link", destinationUrl: "https://example.com/x" },
    ],
    ...overrides,
  };
}

const commentJob = {
  id: "job_1",
  attemptsMade: 0,
  data: {
    instagramAccountId: "ig_1",
    commentId: "comment_1",
    commentText: "LINK",
    commenterId: "user_1",
    commenterName: "mia",
    mediaId: "media_1",
  },
};

function postbackJob(payload: string, extra: Record<string, unknown> = {}, timestamp?: number) {
  return {
    name: "process-postback",
    id: "pb_1",
    attemptsMade: 0,
    timestamp,
    data: {
      instagramAccountId: "ig_1",
      userId: "user_1",
      payload,
      ...extra,
    },
  };
}

function messageJob(timestamp?: number) {
  return {
    name: "process-message",
    id: "msg_job_1",
    attemptsMade: 0,
    timestamp,
    data: {
      instagramAccountId: "ig_1",
      messageId: "mid_1",
      messageText: "hello",
      senderId: "user_1",
    },
  };
}

function recipientRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "rec_1",
    workspaceId: "ws_1",
    automationId: "auto_1",
    userId: "user_1",
    commenterName: "mia",
    clickToken: TOKEN,
    followReminderDueAt: null,
    linkReminderDueAt: null,
    lastInteractionAt: new Date(NOW.getTime() - 4 * 60 * MIN),
    linkSentAt: null,
    linkClickedAt: null,
    followReminderSentAt: null,
    linkReminderSentAt: null,
    reminderError: null,
    automation: makeAutomation(),
    ...overrides,
  };
}

function dueFollowRow(overrides: Record<string, unknown> = {}) {
  return recipientRow({
    followReminderDueAt: new Date(NOW.getTime() - MIN),
    ...overrides,
  });
}

function dueLinkRow(overrides: Record<string, unknown> = {}) {
  return recipientRow({
    linkSentAt: new Date(NOW.getTime() - 20 * 60 * MIN),
    linkReminderDueAt: new Date(NOW.getTime() - MIN),
    lastInteractionAt: new Date(NOW.getTime() - 20 * 60 * MIN),
    ...overrides,
  });
}

/** Queue one row for the sweep to find, then nothing. */
function sweepFinds(row: ReturnType<typeof recipientRow>) {
  mockPrisma.dmRecipient.findMany
    .mockResolvedValueOnce([{ id: row.id }])
    .mockResolvedValue([]);
  mockPrisma.dmRecipient.findUnique.mockResolvedValue(row);
}

type UpdateArgs = { where: Record<string, unknown>; data: Record<string, unknown> };

function updateCalls(): UpdateArgs[] {
  return mockPrisma.dmRecipient.updateMany.mock.calls.map((c) => c[0] as UpdateArgs);
}

function claimCall(field: "followReminderSentAt" | "linkReminderSentAt") {
  return updateCalls().find((c) => c.data[field] instanceof Date);
}

function dueClearedFor(field: "followReminderDueAt" | "linkReminderDueAt") {
  return updateCalls().some((c) => c.data[field] === null);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetAllMocks();
  // The code reads the real clock when a DM goes out, so pin it to NOW too.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);

  mockPrisma.automation.findMany.mockResolvedValue([makeAutomation()]);
  mockPrisma.automation.findFirst.mockResolvedValue(makeAutomation());
  mockPrisma.dmLog.findUnique.mockResolvedValue(null);
  mockPrisma.dmLog.create.mockResolvedValue({});
  mockPrisma.dmLog.findFirst.mockImplementation(
    async (args: { where?: { status?: string } } = {}) =>
      args.where?.status === "SENT" ? null : { commenterName: "mia" }
  );
  mockPrisma.dmLog.upsert.mockResolvedValue({});
  mockPrisma.dmLog.update.mockResolvedValue({});
  mockPrisma.dmRecipient.upsert.mockResolvedValue({
    id: "rec_1",
    clickToken: TOKEN,
    lastInteractionAt: null,
  });
  mockPrisma.dmRecipient.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.dmRecipient.findUnique.mockResolvedValue(null);
  mockPrisma.dmRecipient.findMany.mockResolvedValue([]);
  mockDecryptToken.mockReturnValue("decrypted");
  mockMatchKeywords.mockReturnValue({ matched: true, matchedKeyword: "LINK" });
  mockReserveWorkspaceDMSend.mockResolvedValue({
    allowed: true,
    reserved: true,
    remaining: 100,
    limit: 2000,
    periodStart: usagePeriodStart,
  });
  mockReleaseWorkspaceDMReservation.mockResolvedValue({ count: 1 });
  mockReserveDMSlot.mockResolvedValue({
    allowed: true,
    currentCount: 1,
    remainingDMs: 700,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  });
  mockSendPrivateReplyWithButton.mockResolvedValue({});
  mockSendPrivateReplyWithLinkButton.mockResolvedValue({});
  mockSendPrivateReply.mockResolvedValue({});
  mockSendDirectMessageWithButton.mockResolvedValue({});
  mockSendDirectMessage.mockResolvedValue({});
  mockSendDirectMessageWithLinkButton.mockResolvedValue({});
  mockGetUserFollowStatus.mockResolvedValue(true);
  mockRecordFollowCheck.mockResolvedValue(undefined);
  mockQueueAdd.mockResolvedValue({});
});

afterEach(() => {
  vi.useRealTimers();
});

describe("first DM when a reminder is on (processComment)", () => {
  it("gives a confirmed follower the default opening button, not the link", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true);
    await getProcessor()(commentJob);

    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledTimes(1);
    const args = mockSendPrivateReplyWithButton.mock.calls[0];
    expect(args[3]).toContain("Tap the button below");
    expect(args[3]).toContain("mia");
    expect(args[4]).toBe(CAMPAIGN_DEFAULTS.openingDmButtonLabel);
    expect(args[5]).toBe("followcheck:auto_1");
  });

  it("sends the follow prompt, once, to someone who does not follow", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false);
    await getProcessor()(commentJob);

    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledTimes(1);
    const args = mockSendPrivateReplyWithButton.mock.calls[0];
    expect(args[3]).toContain("Follow me first");
    expect(args[4]).toBe(CAMPAIGN_DEFAULTS.followPromptButtonLabel);
    expect(args[5]).toBe("followcheck:auto_1");
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
    // No tap yet, so nothing is scheduled and no row exists.
    expect(mockPrisma.dmRecipient.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.dmRecipient.updateMany).not.toHaveBeenCalled();
  });

  it("uses a reveal: button on a campaign with no follow gate", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      makeAutomation({ requireFollow: false, followReminderEnabled: false }),
    ]);
    await getProcessor()(commentJob);

    expect(mockGetUserFollowStatus).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
    const args = mockSendPrivateReplyWithButton.mock.calls[0];
    expect(args[5]).toBe("reveal:auto_1");
  });

  it("leaves a campaign with its own opening DM exactly as it was", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      makeAutomation({
        openingDmEnabled: true,
        openingDmMessage: "Custom opener for {username}",
        openingDmButtonLabel: "Yes please",
      }),
    ]);
    await getProcessor()(commentJob);

    expect(mockGetUserFollowStatus).not.toHaveBeenCalled();
    const args = mockSendPrivateReplyWithButton.mock.calls[0];
    expect(args[3]).toBe("Custom opener for mia");
    expect(args[4]).toBe("Yes please");
    expect(args[5]).toBe("followcheck:auto_1");
  });

  it("sends the link straight from the comment when both reminders are off", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      makeAutomation({ followReminderEnabled: false, linkReminderEnabled: false }),
    ]);
    await getProcessor()(commentJob);

    expect(mockSendPrivateReplyWithButton).not.toHaveBeenCalled();
    const buttons = mockSendPrivateReplyWithLinkButton.mock.calls[0][4];
    expect(buttons[0].url).toMatch(/\/r\/slug1$/);
  });

  it("ignores a stored link reminder flag once the link is gone", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      makeAutomation({
        requireFollow: false,
        followReminderEnabled: false,
        linkReminderEnabled: true,
        trackedLinks: [],
      }),
    ]);
    await getProcessor()(commentJob);

    // Nothing to remind about, so the old direct private reply is untouched.
    expect(mockSendPrivateReplyWithButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).toHaveBeenCalledTimes(1);
  });
});

describe("taps (processPostback)", () => {
  it("opens the window and schedules the follow reminder when the tap ends in the follow prompt", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false);
    const tapTime = NOW.getTime() - 3_000;
    await getProcessor()(postbackJob("followcheck:auto_1", {}, tapTime));

    const upsert = mockPrisma.dmRecipient.upsert.mock.calls[0][0];
    expect(upsert.create.lastInteractionAt).toEqual(new Date(tapTime));
    expect(upsert.create.clickToken).toBeTruthy();
    expect(upsert.where).toEqual({
      automationId_userId: { automationId: "auto_1", userId: "user_1" },
    });

    expect(mockSendDirectMessageWithButton).toHaveBeenCalledTimes(1);
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();

    const schedule = updateCalls().find((c) => "followReminderDueAt" in c.data);
    expect(schedule?.where).toMatchObject({
      id: "rec_1",
      followReminderDueAt: null,
      followReminderSentAt: null,
    });
    const due = schedule?.data.followReminderDueAt as Date;
    expect(due.getTime() - Date.now()).toBeGreaterThan(179 * MIN);
    expect(due.getTime() - Date.now()).toBeLessThan(181 * MIN);
  });

  it("only moves lastInteractionAt forward", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false);
    const tapTime = NOW.getTime();
    mockPrisma.dmRecipient.upsert.mockResolvedValue({
      id: "rec_1",
      clickToken: TOKEN,
      lastInteractionAt: new Date(tapTime - 60_000),
    });
    await getProcessor()(postbackJob("followcheck:auto_1", {}, tapTime));

    const move = updateCalls().find((c) => "lastInteractionAt" in c.data);
    expect(move?.where.OR).toEqual([
      { lastInteractionAt: null },
      { lastInteractionAt: { lt: new Date(tapTime) } },
    ]);
  });

  it("delivers the link with the person's token, then starts the link reminder", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true);
    await getProcessor()(postbackJob("followcheck:auto_1"));

    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalledTimes(1);
    const buttons = mockSendDirectMessageWithLinkButton.mock.calls[0][4];
    expect(buttons[0].url).toMatch(new RegExp(`/r/slug1\\?u=${TOKEN}$`));

    const delivered = updateCalls().find((c) => "linkSentAt" in c.data);
    expect(delivered?.data.followReminderDueAt).toBeNull();

    const schedule = updateCalls().find((c) => c.data.linkReminderDueAt instanceof Date);
    expect(schedule?.where).toMatchObject({
      id: "rec_1",
      linkReminderSentAt: null,
      linkClickedAt: null,
    });
    const due = (schedule?.data.linkReminderDueAt as Date).getTime() - Date.now();
    expect(due).toBeGreaterThan(1199 * MIN);
    expect(due).toBeLessThan(1201 * MIN);
  });

  it("tokenises the plain-text fallback link too", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true);
    mockSendDirectMessageWithLinkButton.mockRejectedValue(
      new MetaApiError(100, undefined, undefined, "Invalid button template")
    );
    await getProcessor()(postbackJob("followcheck:auto_1"));

    expect(mockSendDirectMessage).toHaveBeenCalledTimes(1);
    expect(mockSendDirectMessage.mock.calls[0][3]).toContain(`/r/slug1?u=${TOKEN}`);
  });

  it("sends the normal untokenised link when the recipient row cannot be created", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true);
    mockPrisma.dmRecipient.upsert.mockRejectedValue(new Error("db down"));
    mockPrisma.dmRecipient.findUnique.mockRejectedValue(new Error("db down"));

    await expect(getProcessor()(postbackJob("followcheck:auto_1"))).resolves.toBeUndefined();

    const buttons = mockSendDirectMessageWithLinkButton.mock.calls[0][4];
    expect(buttons[0].url).toMatch(/\/r\/slug1$/);
    expect(mockPrisma.dmRecipient.updateMany).not.toHaveBeenCalled();
  });

  it("never fails or re-sends a delivered DM when the bookkeeping breaks", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true);
    mockPrisma.dmRecipient.updateMany.mockRejectedValue(new Error("db down"));

    await expect(getProcessor()(postbackJob("followcheck:auto_1"))).resolves.toBeUndefined();

    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalledTimes(1);
    expect(mockReleaseWorkspaceDMReservation).not.toHaveBeenCalled();
  });

  it("does not count the read fallback as a tap", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true);
    await getProcessor()(postbackJob("followcheck:auto_1", { fallback: true }));

    const upsert = mockPrisma.dmRecipient.upsert.mock.calls[0][0];
    expect(upsert.create.lastInteractionAt).toBeNull();
    expect(updateCalls().find((c) => "lastInteractionAt" in c.data)).toBeUndefined();
  });

  it("touches nothing and keeps the plain URL when both reminders are off", async () => {
    mockPrisma.automation.findFirst.mockResolvedValue(
      makeAutomation({ followReminderEnabled: false, linkReminderEnabled: false })
    );
    await getProcessor()(postbackJob("followcheck:auto_1"));

    expect(mockPrisma.dmRecipient.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.dmRecipient.updateMany).not.toHaveBeenCalled();
    const buttons = mockSendDirectMessageWithLinkButton.mock.calls[0][4];
    expect(buttons[0].url).toMatch(/\/r\/slug1$/);
  });
});

describe("inbound messages (processMessage)", () => {
  it("updates lastInteractionAt on the person's rows even when no campaign has a DM trigger", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    const at = NOW.getTime() - 1_000;
    await getProcessor()(messageJob(at));

    const touch = updateCalls()[0];
    expect(touch.where).toMatchObject({
      userId: "user_1",
      automation: { instagramAccount: { instagramId: "ig_1" } },
    });
    expect(touch.data).toEqual({ lastInteractionAt: new Date(at) });
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
  });

  it("gives a DM-trigger reply a row with the window already open", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      makeAutomation({ dmTriggerEnabled: true }),
    ]);
    mockGetUserFollowStatus.mockResolvedValue(true);
    const at = NOW.getTime() - 1_000;
    await getProcessor()(messageJob(at));

    const upsert = mockPrisma.dmRecipient.upsert.mock.calls[0][0];
    expect(upsert.create.lastInteractionAt).toEqual(new Date(at));
    const buttons = mockSendDirectMessageWithLinkButton.mock.calls[0][4];
    expect(buttons[0].url).toContain(`?u=${TOKEN}`);
  });
});

describe("sweepReminders: follow reminder", () => {
  it("sends the reminder with the follow button after claiming it", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false);
    sweepFinds(dueFollowRow());

    const result = await sweepReminders(NOW);

    expect(result.sent).toBe(1);
    expect(mockSendDirectMessageWithButton).toHaveBeenCalledTimes(1);
    const args = mockSendDirectMessageWithButton.mock.calls[0];
    expect(args[3]).toContain("Hey mia!");
    expect(args[3]).toContain("the full workflow behind the Girls' Night 3D video");
    expect(args[4]).toBe(CAMPAIGN_DEFAULTS.followPromptButtonLabel);
    expect(args[5]).toBe("followcheck:auto_1");

    const claim = claimCall("followReminderSentAt");
    expect(claim?.where).toEqual({
      id: "rec_1",
      followReminderSentAt: null,
      linkSentAt: null,
    });
    const claimOrder =
      mockPrisma.dmRecipient.updateMany.mock.invocationCallOrder[
        updateCalls().indexOf(claim as UpdateArgs)
      ];
    expect(claimOrder).toBeLessThan(mockSendDirectMessageWithButton.mock.invocationCallOrder[0]);
  });

  it("uses the campaign's own reminder wording and item name", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false);
    sweepFinds(
      dueFollowRow({
        automation: makeAutomation({
          followReminderMessage: "Psst {username}, still want {item}?",
          itemName: "the Santa preset",
        }),
      })
    );
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithButton.mock.calls[0][3]).toBe(
      "Psst mia, still want the Santa preset?"
    );
  });

  it("sends the link instead when they followed in the meantime, and starts the link reminder", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true);
    // Tapped 3 h ago (the follow delay): a 20 h link reminder still fits in 24 h.
    sweepFinds(
      dueFollowRow({ lastInteractionAt: new Date(NOW.getTime() - 180 * MIN) })
    );

    const result = await sweepReminders(NOW);

    expect(result.sent).toBe(1);
    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    const buttons = mockSendDirectMessageWithLinkButton.mock.calls[0][4];
    expect(buttons[0].url).toContain(`?u=${TOKEN}`);
    expect(claimCall("followReminderSentAt")).toBeDefined();
    const scheduled = updateCalls().find((c) => c.data.linkReminderDueAt instanceof Date);
    expect(scheduled?.data.linkReminderDueAt).toEqual(new Date(NOW.getTime() + 1200 * MIN));
  });

  it("does not schedule the link reminder when it would land after the window", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true);
    sweepFinds(
      dueFollowRow({
        lastInteractionAt: new Date(NOW.getTime() - 22 * 60 * MIN),
      })
    );
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalledTimes(1);
    expect(updateCalls().some((c) => c.data.linkReminderDueAt instanceof Date)).toBe(false);
  });

  it("skips (and clears the due date) when the link was already sent", async () => {
    sweepFinds(dueFollowRow({ linkSentAt: new Date(NOW.getTime() - 5 * MIN) }));
    const result = await sweepReminders(NOW);

    expect(result.cleared).toBe(1);
    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
    expect(dueClearedFor("followReminderDueAt")).toBe(true);
  });

  it("skips when it was already sent", async () => {
    sweepFinds(dueFollowRow({ followReminderSentAt: new Date(NOW.getTime() - 5 * MIN) }));
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(dueClearedFor("followReminderDueAt")).toBe(true);
  });

  it("skips once the 24 hour window has closed", async () => {
    sweepFinds(
      dueFollowRow({ lastInteractionAt: new Date(NOW.getTime() - (24 * 60 - 3) * MIN) })
    );
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(mockGetUserFollowStatus).not.toHaveBeenCalled();
    expect(dueClearedFor("followReminderDueAt")).toBe(true);
  });

  it("skips a paused campaign", async () => {
    sweepFinds(dueFollowRow({ automation: makeAutomation({ isActive: false }) }));
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(dueClearedFor("followReminderDueAt")).toBe(true);
  });

  it("skips when the reminder has been switched off", async () => {
    sweepFinds(
      dueFollowRow({ automation: makeAutomation({ followReminderEnabled: false }) })
    );
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(dueClearedFor("followReminderDueAt")).toBe(true);
  });

  it("skips when follow status is unknown", async () => {
    mockGetUserFollowStatus.mockResolvedValue(null);
    sweepFinds(dueFollowRow());
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
    expect(claimCall("followReminderSentAt")).toBeUndefined();
    expect(dueClearedFor("followReminderDueAt")).toBe(true);
  });
});

describe("sweepReminders: link reminder", () => {
  it("sends the reminder text with tokenised link buttons", async () => {
    sweepFinds(dueLinkRow());
    const result = await sweepReminders(NOW);

    expect(result.sent).toBe(1);
    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalledTimes(1);
    const args = mockSendDirectMessageWithLinkButton.mock.calls[0];
    expect(args[3]).toContain("haven't opened the full workflow behind the Girls' Night 3D video");
    expect(args[4][0].url).toMatch(new RegExp(`/r/slug1\\?u=${TOKEN}$`));
    expect(args[4][0].title).toBe("Get it");

    const claim = claimCall("linkReminderSentAt");
    expect(claim?.where).toEqual({
      id: "rec_1",
      linkReminderSentAt: null,
      linkClickedAt: null,
    });
  });

  it("tokenises every link in the plain-text fallback", async () => {
    mockSendDirectMessageWithLinkButton.mockRejectedValue(
      new MetaApiError(100, undefined, undefined, "Invalid button template")
    );
    sweepFinds(
      dueLinkRow({
        automation: makeAutomation({
          trackedLinks: [
            { slug: "slug1", label: "A", destinationUrl: "https://example.com/a" },
            { slug: "slug2", label: "B", destinationUrl: "https://example.com/b" },
          ],
        }),
      })
    );
    await sweepReminders(NOW);

    const text = mockSendDirectMessage.mock.calls[0][3] as string;
    expect(text).toContain(`/r/slug1?u=${TOKEN}`);
    expect(text).toContain(`/r/slug2?u=${TOKEN}`);
  });

  it("does not remind someone who already opened the link", async () => {
    sweepFinds(dueLinkRow({ linkClickedAt: new Date(NOW.getTime() - 60 * MIN) }));
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
    expect(dueClearedFor("linkReminderDueAt")).toBe(true);
  });

  it("does not send twice", async () => {
    sweepFinds(dueLinkRow({ linkReminderSentAt: new Date(NOW.getTime() - 60 * MIN) }));
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
  });

  it("skips when the window closed, the campaign is paused or the reminder is off", async () => {
    for (const row of [
      dueLinkRow({ lastInteractionAt: new Date(NOW.getTime() - 25 * 60 * MIN) }),
      dueLinkRow({ automation: makeAutomation({ isActive: false }) }),
      dueLinkRow({ automation: makeAutomation({ linkReminderEnabled: false }) }),
      dueLinkRow({ automation: makeAutomation({ trackedLinks: [] }) }),
    ]) {
      mockPrisma.dmRecipient.updateMany.mockClear();
      sweepFinds(row);
      await sweepReminders(NOW);
      expect(dueClearedFor("linkReminderDueAt")).toBe(true);
    }
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
  });
});

describe("sweepReminders: safety", () => {
  it("sends nothing when another worker won the claim", async () => {
    mockPrisma.dmRecipient.updateMany.mockResolvedValue({ count: 0 });
    mockGetUserFollowStatus.mockResolvedValue(false);
    sweepFinds(dueFollowRow());
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the claim query itself fails, and gives the reservation back", async () => {
    mockPrisma.dmRecipient.updateMany.mockRejectedValue(new Error("db blip"));
    sweepFinds(dueLinkRow());
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledTimes(1);
  });

  it("holds the reminder back, unclaimed, when the hourly account limit is hit", async () => {
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 750,
      remainingDMs: 0,
      shouldRequeue: true,
      requeueDelayMs: 1_800_000,
      shouldSkip: false,
      reserved: false,
    });
    mockGetUserFollowStatus.mockResolvedValue(false);
    sweepFinds(dueFollowRow());
    const result = await sweepReminders(NOW);

    expect(result.deferred).toBe(1);
    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(claimCall("followReminderSentAt")).toBeUndefined();
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledTimes(1);
    const retry = updateCalls().find((c) => c.data.followReminderDueAt instanceof Date);
    expect((retry?.data.followReminderDueAt as Date).getTime()).toBeGreaterThan(NOW.getTime());
  });

  it("holds the reminder back, unclaimed, when the workspace limit is hit", async () => {
    mockReserveWorkspaceDMSend.mockResolvedValue({
      allowed: false,
      reserved: false,
      remaining: 0,
      limit: 2000,
      periodStart: usagePeriodStart,
    });
    sweepFinds(dueLinkRow());
    const result = await sweepReminders(NOW);

    expect(result.deferred).toBe(1);
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
    expect(claimCall("linkReminderSentAt")).toBeUndefined();
    expect(mockReserveDMSlot).not.toHaveBeenCalled();
  });

  it("clears instead of deferring when the retry would land after the window", async () => {
    mockReserveWorkspaceDMSend.mockResolvedValue({
      allowed: false,
      reserved: false,
      remaining: 0,
      limit: 2000,
      periodStart: usagePeriodStart,
    });
    sweepFinds(
      dueLinkRow({ lastInteractionAt: new Date(NOW.getTime() - (24 * 60 - 8) * MIN) })
    );
    await sweepReminders(NOW);

    expect(dueClearedFor("linkReminderDueAt")).toBe(true);
  });

  it("does not send a second time after an ambiguous failure (timeout)", async () => {
    mockSendDirectMessageWithLinkButton.mockRejectedValue(new Error("fetch failed"));
    sweepFinds(dueLinkRow());
    const first = await sweepReminders(NOW);

    expect(first.failed).toBe(1);
    // The button send timed out: a plain-text retry could double-send.
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    // The claim is never undone, and the unknown outcome is recorded.
    expect(updateCalls().some((c) => c.data.linkReminderSentAt === null)).toBe(false);
    const error = updateCalls().find((c) => typeof c.data.reminderError === "string");
    expect(error?.data.reminderError).toContain("not retried");
    expect(mockReleaseWorkspaceDMReservation).not.toHaveBeenCalled();

    // The row is no longer due (claim cleared it), so the next tick finds nothing.
    mockPrisma.dmRecipient.findMany.mockResolvedValue([]);
    await sweepReminders(NOW);
    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalledTimes(1);
  });

  it("records a definite refusal from Meta, gives the reservation back, and does not retry", async () => {
    mockSendDirectMessageWithButton.mockRejectedValue(
      new MetaApiError(551, undefined, undefined, "User unavailable")
    );
    mockGetUserFollowStatus.mockResolvedValue(false);
    sweepFinds(dueFollowRow());
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithButton).toHaveBeenCalledTimes(1);
    const error = updateCalls().find((c) => typeof c.data.reminderError === "string");
    expect(error?.data.reminderError).toContain("User unavailable");
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledTimes(1);
    expect(updateCalls().some((c) => c.data.followReminderSentAt === null)).toBe(false);
  });

  it("treats a Meta rate limit after the send as final too", async () => {
    mockSendDirectMessageWithLinkButton.mockRejectedValue(new RateLimitError("slow down"));
    sweepFinds(dueLinkRow());
    await sweepReminders(NOW);

    expect(mockSendDirectMessageWithLinkButton).toHaveBeenCalledTimes(1);
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(updateCalls().some((c) => c.data.linkReminderSentAt === null)).toBe(false);
  });

  it("never overlaps itself", async () => {
    let release: (value: unknown) => void = () => {};
    mockPrisma.dmRecipient.findMany.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve))
    );
    const first = sweepReminders(NOW);
    const second = await sweepReminders(NOW);

    expect(second.overlapped).toBe(true);
    release([]);
    expect((await first).overlapped).toBe(false);
    // And it is free again afterwards.
    expect((await sweepReminders(NOW)).overlapped).toBe(false);
  });

  it("keeps going when one row blows up", async () => {
    mockPrisma.dmRecipient.findMany
      .mockResolvedValueOnce([{ id: "bad" }, { id: "rec_1" }])
      .mockResolvedValue([]);
    mockPrisma.dmRecipient.findUnique
      .mockRejectedValueOnce(new Error("db blip"))
      .mockResolvedValueOnce(dueLinkRow());
    const result = await sweepReminders(NOW);

    expect(result.failed).toBe(1);
    expect(result.sent).toBe(1);
  });

  it("does not re-read a row it already looked at in the same sweep", async () => {
    mockPrisma.dmRecipient.findMany
      .mockResolvedValueOnce([{ id: "rec_1" }])
      .mockResolvedValue([]);
    mockPrisma.dmRecipient.findUnique.mockResolvedValue(dueLinkRow());
    mockReserveWorkspaceDMSend.mockResolvedValue({
      allowed: false,
      reserved: false,
      remaining: 0,
      limit: 2000,
      periodStart: usagePeriodStart,
    });
    await sweepReminders(NOW);

    const second = mockPrisma.dmRecipient.findMany.mock.calls[1]?.[0];
    expect(second?.where.id).toEqual({ notIn: ["rec_1"] });
  });
});
