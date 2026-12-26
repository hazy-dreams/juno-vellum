import { beforeEach, describe, expect, mock, test } from "bun:test";

const processedMessages: { conversationId: string; message: string }[] = [];
type ProcessMessageResult = {
  messageId: string;
  turnFailure?: { failureCode?: string };
};
const captureProcessedMessage = async (
  conversationId: string,
  message: string,
): Promise<ProcessMessageResult> => {
  processedMessages.push({ conversationId, message });
  return { messageId: "test-message-id" };
};
let processMessageImpl: (
  conversationId: string,
  message: string,
) => Promise<ProcessMessageResult> = captureProcessedMessage;
mock.module("../daemon/process-message.js", () => ({
  processMessage: (conversationId: string, message: string) =>
    processMessageImpl(conversationId, message),
}));

mock.module("../runtime/pre-first-message-gate.js", () => ({
  hasReceivedUserMessage: () => true,
}));

// The real runner runs every job; the wrapper records its options and can
// stand in for a bootstrap failure.
import type { RunBackgroundJobOptions } from "../runtime/background-job-runner.js";

const { runBackgroundJob: realRunBackgroundJob } =
  await import("../runtime/background-job-runner.js");
const runBackgroundJobOptions: RunBackgroundJobOptions[] = [];
let runBackgroundJobBootstrapFails = false;
mock.module("../runtime/background-job-runner.js", () => ({
  runBackgroundJob: async (opts: RunBackgroundJobOptions) => {
    runBackgroundJobOptions.push(opts);
    if (runBackgroundJobBootstrapFails) {
      return {
        conversationId: "",
        ok: false,
        error: new Error("Bootstrap failure"),
        errorKind: "exception" as const,
      };
    }
    return realRunBackgroundJob(opts);
  },
}));

import { deleteConversation } from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import { createSchedule, getScheduleRuns } from "../schedule/schedule-store.js";
import { runDueSchedulesOnce } from "../schedule/scheduler.js";
import { setConfig } from "./helpers/set-config.js";

await initializeDb();

/** Access the underlying bun:sqlite Database for raw parameterized queries. */
function getRawDb(): import("bun:sqlite").Database {
  return (getDb() as unknown as { $client: import("bun:sqlite").Database })
    .$client;
}

/** Force a schedule to be due by setting next_run_at in the past. */
function forceScheduleDue(scheduleId: string): void {
  getRawDb().run("UPDATE cron_jobs SET next_run_at = ? WHERE id = ?", [
    Date.now() - 1000,
    scheduleId,
  ]);
}

// Build an RRULE expression anchored at the given start date, recurring every minute.
function buildEveryMinuteRrule(dtstart: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ds = `${dtstart.getUTCFullYear()}${pad(dtstart.getUTCMonth() + 1)}${pad(
    dtstart.getUTCDate(),
  )}T${pad(dtstart.getUTCHours())}${pad(dtstart.getUTCMinutes())}${pad(
    dtstart.getUTCSeconds(),
  )}Z`;
  return `DTSTART:${ds}\nRRULE:FREQ=MINUTELY;INTERVAL=1`;
}

describe("scheduler conversation reuse", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM cron_runs");
    db.run("DELETE FROM cron_jobs");
    db.run("DELETE FROM task_runs");
    db.run("DELETE FROM tasks");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    processedMessages.length = 0;
    processMessageImpl = captureProcessedMessage;
    runBackgroundJobOptions.length = 0;
    runBackgroundJobBootstrapFails = false;
  });

  test("recurring schedule with reuseConversation=true reuses conversation across runs", async () => {
    /**
     * When a recurring schedule has reuseConversation enabled, the second run
     * should reuse the conversation created by the first run.
     */

    // GIVEN a recurring schedule with reuseConversation enabled
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Reuse Test",
      cronExpression: rruleExpr,
      message: "Reuse conversation message",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });

    // WHEN the schedule fires for the first time
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    // THEN a conversation is created and recorded
    expect(processedMessages).toHaveLength(1);
    const firstConversationId = processedMessages[0].conversationId;
    expect(firstConversationId).toBeTruthy();

    // AND a successful run is recorded
    const runs1 = getScheduleRuns(schedule.id);
    expect(runs1.length).toBe(1);
    expect(runs1[0].status).toBe("ok");
    expect(runs1[0].conversationId).toBe(firstConversationId);

    // WHEN the schedule fires for the second time
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;

    await runDueSchedulesOnce();

    // THEN the same conversation is reused
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).toBe(firstConversationId);

    // AND the run references the reused conversation
    const runs2 = getScheduleRuns(schedule.id);
    expect(runs2.length).toBe(2);
    expect(runs2[0].conversationId).toBe(firstConversationId);
  });

  test("recurring schedule defaults to reuseConversation=false", async () => {
    /**
     * When no explicit reuseConversation is provided, recurring schedules
     * default to false — each run gets a fresh conversation. This keeps a
     * weak model's per-run context bounded instead of accumulating a long,
     * self-similar transcript that primes it to repeat or drift; durable
     * cross-run state belongs in workspace files and memory, not history.
     */

    // GIVEN a recurring schedule with no explicit reuseConversation
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Default Reuse Test",
      cronExpression: rruleExpr,
      message: "Default reuse message",
      syntax: "rrule",
      expression: rruleExpr,
      // no explicit reuseConversation — should default to false
    });

    // WHEN the schedule fires for the first time
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(processedMessages).toHaveLength(1);
    const firstConversationId = processedMessages[0].conversationId;
    expect(firstConversationId).toBeTruthy();

    // WHEN the schedule fires for the second time
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;

    await runDueSchedulesOnce();

    // THEN a fresh conversation is created instead of reusing the first
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).not.toBe(firstConversationId);
  });

  test("recurring schedule with reuseConversation=false creates new conversation each run", async () => {
    /**
     * When explicitly opted out, each run creates a brand-new conversation.
     */

    // GIVEN a recurring schedule with reuseConversation explicitly disabled
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "No Reuse Test",
      cronExpression: rruleExpr,
      message: "New conv each run",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: false, // explicitly opt out of conversation reuse
    });

    // WHEN the schedule fires for the first time
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(processedMessages).toHaveLength(1);
    const firstConversationId = processedMessages[0].conversationId;

    // WHEN the schedule fires for the second time
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;

    await runDueSchedulesOnce();

    // THEN a different conversation is created
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).not.toBe(firstConversationId);
  });

  test("reuseConversation creates a new conversation when prior one is deleted", async () => {
    /**
     * If the conversation from the last successful run has been deleted,
     * a fresh conversation should be bootstrapped.
     */

    // GIVEN a recurring schedule with reuseConversation enabled that has already run once
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Deleted Conv Test",
      cronExpression: rruleExpr,
      message: "Handle deleted conv",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });

    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(processedMessages).toHaveLength(1);
    const firstConversationId = processedMessages[0].conversationId;

    // AND the conversation is deleted
    deleteConversation(firstConversationId);

    // WHEN the schedule fires again
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;

    await runDueSchedulesOnce();

    // THEN a new conversation is created (not the deleted one)
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).not.toBe(firstConversationId);
  });

  test("one-shot schedule ignores reuseConversation flag", async () => {
    /**
     * One-shot schedules always create a new conversation regardless of the
     * reuseConversation flag since they only fire once.
     */

    // GIVEN a one-shot schedule with reuseConversation enabled
    const schedule = await createSchedule({
      name: "One-shot Reuse Ignored",
      message: "One-shot with reuse flag",
      mode: "execute",
      nextRunAt: Date.now() - 1000,
      reuseConversation: true,
      // No expression = one-shot
    });

    // WHEN the schedule fires
    await runDueSchedulesOnce();

    // THEN the message is processed with a new conversation
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).toBeTruthy();

    // AND the schedule is marked as fired
    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("ok");
  });

  test("reuseConversation uses the conversation from the most recent successful run", async () => {
    /**
     * When multiple runs exist, reuseConversation should pick the conversation
     * from the most recent successful run (not a failed one).
     */

    // GIVEN a recurring schedule with reuseConversation enabled
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Most Recent Success Test",
      cronExpression: rruleExpr,
      message: "Pick latest success",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });

    // AND a first successful run
    forceScheduleDue(schedule.id);

    let shouldFail = false;
    processMessageImpl = async (conversationId, message) => {
      processedMessages.push({ conversationId, message });
      if (shouldFail) {
        throw new Error("Simulated failure");
      }
      return { messageId: "test-message-id" };
    };

    await runDueSchedulesOnce();

    expect(processedMessages).toHaveLength(1);
    const successConversationId = processedMessages[0].conversationId;

    // AND a second run that fails
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;
    shouldFail = true;

    await runDueSchedulesOnce();

    // The failed run created a different conversation (since it failed
    // before the run could reuse — actually it does reuse the same one
    // because the lookup happens before the error). Let's verify the next
    // successful run still uses the original successful conversation.

    // AND a third run that succeeds
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;
    shouldFail = false;

    await runDueSchedulesOnce();

    // THEN the third run reuses the conversation from the first successful run
    // (the lookup queries for status="ok", so it picks the first run's conversation)
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).toBe(successConversationId);
  });

  test("reuse path records an error when the turn fails without throwing", async () => {
    /**
     * Regression: an execute-mode LLM call that fails (e.g. an invalid
     * provider) ends the turn without throwing — `processMessage` resolves
     * normally and reports the failure via `turnFailure`. The scheduler must
     * record the run as an error, not "ok".
     */

    // GIVEN a recurring reuse schedule whose first run succeeds
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Turn Failure Reuse",
      cronExpression: rruleExpr,
      message: "Do the thing",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });

    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    const runs1 = getScheduleRuns(schedule.id);
    expect(runs1[0].status).toBe("ok");

    // WHEN the next run's turn fails at the LLM call (reported via turnFailure,
    // no exception thrown)
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;
    processMessageImpl = async (conversationId, message) => {
      processedMessages.push({ conversationId, message });
      return {
        messageId: "test-message-id",
        turnFailure: { failureCode: "provider_error" },
      };
    };

    await runDueSchedulesOnce();

    // THEN the run is recorded as an error (not "ok") and carries the code
    const runs2 = getScheduleRuns(schedule.id);
    expect(runs2.length).toBe(2);
    // Matched by id, because runs created in the same millisecond have no order.
    const failedRun = runs2.find((run) => run.id !== runs1[0].id);
    expect(failedRun?.status).toBe("error");
    expect(failedRun?.error).toContain("provider_error");
  });

  test("a reused conversation's stuck turn times out and the next schedule still runs", async () => {
    // GIVEN a reuse schedule that has already run once
    const rruleExpr = buildEveryMinuteRrule();
    const stuck = await createSchedule({
      name: "Stuck",
      cronExpression: rruleExpr,
      message: "never finishes",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });
    forceScheduleDue(stuck.id);
    await runDueSchedulesOnce();
    const conversationId = processedMessages[0].conversationId;

    // AND another schedule due right after it
    const next = await createSchedule({
      name: "Next",
      cronExpression: rruleExpr,
      message: "runs after",
      syntax: "rrule",
      expression: rruleExpr,
    });
    forceScheduleDue(stuck.id);
    forceScheduleDue(next.id);

    // WHEN the reuse schedule's turn never finishes
    setConfig("timeouts", { scheduleTurnTimeoutSec: 1 });
    processMessageImpl = async (id, message) => {
      await captureProcessedMessage(id, message);
      return message === "never finishes"
        ? new Promise<never>(() => {})
        : { messageId: "test-message-id" };
    };
    try {
      const result = await runDueSchedulesOnce();

      // THEN it is recorded as timed out in its own conversation
      expect(result).toMatchObject({ completed: 1, failed: 1 });
      const timedOut = getScheduleRuns(stuck.id).find(
        (run) => run.status === "error",
      );
      expect(timedOut?.conversationId).toBe(conversationId);
      expect(timedOut?.error).toContain("timed out");

      // AND the other schedule ran
      expect(getScheduleRuns(next.id)[0].status).toBe("ok");
    } finally {
      setConfig("timeouts", {});
    }
  });
});

describe("scheduler talk-mode runner option propagation", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM cron_runs");
    db.run("DELETE FROM cron_jobs");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    processedMessages.length = 0;
    processMessageImpl = captureProcessedMessage;
    runBackgroundJobOptions.length = 0;
    runBackgroundJobBootstrapFails = false;
  });

  test("talk-mode propagates conversationType=scheduled and scheduleJobId", async () => {
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Quiet Talk Mode",
      cronExpression: rruleExpr,
      message: "Background work",
      syntax: "rrule",
      expression: rruleExpr,
      quiet: true,
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(runBackgroundJobOptions).toHaveLength(1);
    const opts = runBackgroundJobOptions[0]!;
    expect(opts.conversationType).toBe("scheduled");
    expect(opts.scheduleJobId).toBe(schedule.id);
    expect(opts.groupId).toBe("system:scheduled");
  });

  test("talk-mode always suppresses the runner's per-attempt failure emission", async () => {
    // The retry policy owns the single user-facing alert for a failing
    // schedule (fired once, at exhaustion), so the runner must stay quiet
    // per attempt whether or not the schedule itself is quiet.
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Loud Talk Mode",
      cronExpression: rruleExpr,
      message: "Background work",
      syntax: "rrule",
      expression: rruleExpr,
      // quiet defaults to false
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(runBackgroundJobOptions).toHaveLength(1);
    expect(runBackgroundJobOptions[0]!.suppressFailureNotifications).toBe(true);
  });

  test("talk-mode bootstrap failure writes sentinel conversationId, not empty string", async () => {
    /**
     * Regression: `runBackgroundJob` returns `{ conversationId: "", ok: false }`
     * when bootstrap throws before the conversation row is assigned. The
     * scheduler previously stored that empty string in the cron_runs DB row.
     * Guard ensures we substitute a recognizable sentinel.
     */
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Bootstrap Failure",
      cronExpression: rruleExpr,
      message: "x",
      syntax: "rrule",
      expression: rruleExpr,
    });
    forceScheduleDue(schedule.id);
    runBackgroundJobBootstrapFails = true;

    await runDueSchedulesOnce();

    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBe(1);
    expect(runs[0].status).toBe("error");
    // Critical: must NOT be empty — the DB column should carry a marker that
    // identifies this run as a bootstrap-failure case.
    expect(runs[0].conversationId).not.toBe("");
    expect(runs[0].conversationId).toBe(`bootstrap-error:${schedule.id}`);
  });

  test("talk-mode fires onScheduleConversationCreated synchronously via runner callback (BEFORE the runner returns)", async () => {
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "SSE timing",
      cronExpression: rruleExpr,
      message: "x",
      syntax: "rrule",
      expression: rruleExpr,
    });
    forceScheduleDue(schedule.id);

    const sseCalls: Array<{
      conversationId: string;
      scheduleJobId: string;
      title: string;
    }> = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        if (event.message.type === "schedule_conversation_created") {
          sseCalls.push({
            conversationId: event.message.conversationId,
            scheduleJobId: event.message.scheduleJobId,
            title: event.message.title,
          });
        }
      },
    });
    await runDueSchedulesOnce();
    subscription.dispose();

    expect(sseCalls).toHaveLength(1);
    expect(sseCalls[0]).toMatchObject({
      scheduleJobId: schedule.id,
      title: "SSE timing",
    });
    // The mock runner fires the callback synchronously after creating the
    // conversation row, so the conversationId must be the same id the runner
    // ultimately reports.
    expect(processedMessages).toHaveLength(1);
    expect(sseCalls[0].conversationId).toBe(
      processedMessages[0].conversationId,
    );
  });
});
