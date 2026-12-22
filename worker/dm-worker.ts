import { createDMWorker } from "@/lib/queue/dm-worker";
import { recordWorkerHeartbeat } from "@/lib/ops/worker-health";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { sweepReminders } from "@/lib/reminders/sweep";
import { createScheduledCampaigns } from "@/lib/social/scheduled";
import { sweepSocialComments } from "@/lib/social/sweep";
import os from "node:os";

const worker = createDMWorker();
const startedAt = new Date().toISOString();
const HEARTBEAT_INTERVAL_MS = 30_000;
// Polling safety net for comments that webhooks miss. Runs in the worker because
// it must fire every few minutes and Vercel's free crons only run once a day.
const POLL_INTERVAL_MS = Number(
  process.env.COMMENT_POLL_INTERVAL_MS ?? 5 * 60_000
);

console.log("[DM Worker] Started");

async function heartbeat() {
  try {
    await recordWorkerHeartbeat({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Heartbeat failed:", message);
  }
}

void heartbeat();
const heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS);

async function pollComments() {
  try {
    await reconcileComments();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Comment reconciliation failed:", message);
  }
}

// Reminder DMs (docs/reminders.md) ride the same tick, but run beside the
// comment sweep rather than after it: a slow or failing reconciliation must not
// delay or stop reminders, and the reverse. sweepReminders() refuses to overlap
// itself, so a slow sweep just makes the next tick a no-op.
async function pollReminders() {
  try {
    await sweepReminders();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Reminder sweep failed:", message);
  }
}

// YouTube / Threads / TikTok campaigns (docs/social-replies.md): no usable
// webhooks, so their comments are polled here too. Independent of the others.
async function pollSocial() {
  // First, so a post that just went live is swept in the same pass. A bad
  // schedule file must never stop the replies.
  try {
    await createScheduledCampaigns();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Scheduled campaigns failed:", message);
  }
  try {
    await sweepSocialComments();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Social comment sweep failed:", message);
  }
}

async function poll() {
  await Promise.allSettled([pollComments(), pollReminders(), pollSocial()]);
}

// Kick off one sweep shortly after boot, then on a fixed interval.
setTimeout(() => void poll(), 10_000);
const pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);

async function shutdown(signal: string) {
  console.log(`[DM Worker] ${signal} received, closing worker`);
  clearInterval(heartbeatTimer);
  clearInterval(pollTimer);
  await worker.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
