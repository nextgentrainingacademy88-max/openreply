import { FOLLOWUP_JOB_NAME, getDMQueue } from "./client";

/**
 * Schedule the optional thank-you follow-up after a link was delivered. The
 * deterministic job id keeps repeat deliveries to one follow-up per person.
 */
export async function scheduleFollowUpMessage(
  automation: {
    id: string;
    followUpEnabled: boolean;
    followUpMessage: string | null;
    followUpDelayMinutes: number | null;
    instagramAccount: { instagramId: string };
  },
  userId: string,
  commenterName: string | null
): Promise<void> {
  if (!automation.followUpEnabled || !automation.followUpMessage?.trim()) return;

  await getDMQueue().add(
    FOLLOWUP_JOB_NAME,
    {
      instagramAccountId: automation.instagramAccount.instagramId,
      userId,
      automationId: automation.id,
      commenterName,
    },
    {
      delay: Math.max(0, automation.followUpDelayMinutes ?? 0) * 60_000,
      jobId: `followup_${automation.id}_${userId}`,
    }
  );
}
