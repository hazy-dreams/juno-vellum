import { getConfig } from "../config/loader.js";
import {
  findMainConversationId,
  wakeMainConversation,
} from "../runtime/main-conversation.js";
import type { ScheduleJob } from "./schedule-store.js";

type MainScheduleFields = Pick<ScheduleJob, "message" | "inferenceProfile">;

type MainScheduleOutcome =
  | { status: "done" }
  /** The user is using the conversation, so the run has to start over later. */
  | { status: "busy" }
  | { status: "failed"; error: string };

/**
 * One run of a `mode: "main"` schedule: the assistant follows its message in
 * the main conversation, and only what it says at the end is sent and saved.
 */
export async function runMainSchedule(
  job: MainScheduleFields,
  runId: string,
): Promise<MainScheduleOutcome> {
  try {
    return await run(job, runId);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { status: "failed", error };
  }
}

async function run(
  job: MainScheduleFields,
  runId: string,
): Promise<MainScheduleOutcome> {
  const conversationId = await findMainConversationId();
  if (!conversationId) {
    return {
      status: "failed",
      error:
        "There is no main conversation. It needs the user's iMessage chat.",
    };
  }
  const timeLimitSec = getConfig().timeouts.scheduleTurnTimeoutSec;
  const timeLimit = AbortSignal.timeout(timeLimitSec * 1000);
  const result = await wakeMainConversation({
    conversationId,
    source: "schedule",
    instructions: job.message,
    saveOnlyReply: true,
    skipIfBusy: true,
    signal: timeLimit,
    cronRunId: runId,
    ...(job.inferenceProfile
      ? { forceOverrideProfile: job.inferenceProfile }
      : {}),
  });
  if (result.droppedBy === "message" || result.reason === "timeout") {
    return { status: "busy" };
  }
  if (result.invoked || result.droppedBy === "stop") {
    return { status: "done" };
  }
  return {
    status: "failed",
    error: timeLimit.aborted
      ? `Stopped after ${timeLimitSec} seconds.`
      : `The run failed (${result.reason}).`,
  };
}
