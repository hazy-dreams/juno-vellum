import { getConfig } from "../config/loader.js";
import { getMainConversationId } from "../persistence/main-conversation-store.js";
import { wakeMainConversation } from "../runtime/main-conversation.js";
import { readProactivePermissions } from "./proactive-permissions.js";
import type { ScheduleJob } from "./schedule-store.js";

type ProactiveScheduleFields = Pick<ScheduleJob, "message" | "capabilities">;

type ProactiveScheduleOutcome =
  | { status: "done" }
  /** The user is using the conversation, so the run has to start over later. */
  | { status: "busy" }
  | { status: "failed"; error: string };

/**
 * One run of a `mode: "proactive"` schedule: the assistant follows its message in
 * the main conversation, and only what it says at the end is sent and saved.
 * It uses the conversation's own model, not the schedule's pin, so it can read
 * the conversation from the prompt cache and leaves it warm for the user.
 */
export async function runProactiveSchedule(
  job: ProactiveScheduleFields,
  runId: string,
): Promise<ProactiveScheduleOutcome> {
  try {
    return await run(job, runId);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { status: "failed", error };
  }
}

async function run(
  job: ProactiveScheduleFields,
  runId: string,
): Promise<ProactiveScheduleOutcome> {
  const conversationId = getMainConversationId();
  if (!conversationId) {
    return {
      status: "failed",
      error:
        "There is no main conversation. The database failed to update at startup.",
    };
  }
  const timeLimitSec = getConfig().timeouts.scheduleTurnTimeoutSec;
  const timeLimit = AbortSignal.timeout(timeLimitSec * 1000);
  const result = await wakeMainConversation({
    conversationId,
    source: "schedule",
    instructions: job.message,
    permissions: readProactivePermissions(job.capabilities),
    saveOnlyReply: true,
    skipIfBusy: true,
    signal: timeLimit,
    cronRunId: runId,
  });
  if (result.droppedBy === "message") {
    return { status: "busy" };
  }
  if (result.invoked || result.droppedBy === "stop") {
    return { status: "done" };
  }
  if (timeLimit.aborted) {
    return {
      status: "failed",
      error: `Stopped after ${timeLimitSec} seconds.`,
    };
  }
  if (result.reason === "timeout") {
    return { status: "busy" };
  }
  return { status: "failed", error: `The run failed (${result.reason}).` };
}
