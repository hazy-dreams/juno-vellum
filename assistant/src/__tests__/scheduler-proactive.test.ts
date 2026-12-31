import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";

import type { WakeOptions, WakeResult } from "../runtime/agent-wake.js";

const MAIN = "conv-main";

let guardianChatId: string | null = "chat-123";
let pendingWake = false;
let wakeResult: WakeResult;
const wakes: WakeOptions[] = [];

const guardianDeliveryReader =
  await import("../contacts/guardian-delivery-reader.js");
mock.module("../contacts/guardian-delivery-reader.js", () => ({
  ...guardianDeliveryReader,
  getGuardianDelivery: async () =>
    guardianChatId ? [{ externalChatId: guardianChatId }] : [],
}));
mock.module("../runtime/agent-wake.js", () => ({
  hasPendingAgentWake: () => pendingWake,
  wakeAgentForOpportunity: async (options: WakeOptions) => {
    wakes.push(options);
    return wakeResult;
  },
}));

const { createConversation } =
  await import("../persistence/conversation-crud.js");
const { recordConversationToolSurface } =
  await import("../persistence/conversation-tool-surface.js");
const { getDb } = await import("../persistence/db-connection.js");
const { initializeDb } = await import("../persistence/db-init.js");
const { upsertBinding } =
  await import("../persistence/external-conversation-store.js");
const { ConflictError } = await import("../runtime/routes/errors.js");
const { ROUTES } = await import("../runtime/routes/schedule-routes.js");
const { createSchedule, getSchedule, getScheduleRuns } =
  await import("../schedule/schedule-store.js");
const { runDueSchedulesOnce } = await import("../schedule/scheduler.js");

await initializeDb();

async function createDueJob(
  overrides: Partial<Parameters<typeof createSchedule>[0]> = {},
) {
  const job = await createSchedule({
    name: "Morning briefing",
    message: "Write the briefing.",
    mode: "proactive",
    expression: "0 9 * * *",
    syntax: "cron",
    ...overrides,
  });
  const dueAt = Date.now() - 1000;
  getDb().run(
    `UPDATE cron_jobs SET next_run_at = ${dueAt} WHERE id = '${job.id}'`,
  );
  return { id: job.id, dueAt };
}

function runNow(id: string) {
  const route = ROUTES.find(
    ({ endpoint, method }) =>
      endpoint === "schedules/:id/run" && method === "POST",
  );
  return route!.handler({ pathParams: { id } });
}

beforeEach(() => {
  for (const table of [
    "cron_runs",
    "cron_jobs",
    "external_conversation_bindings",
    "conversations",
  ]) {
    getDb().run(`DELETE FROM ${table}`);
  }
  createConversation({ id: MAIN });
  upsertBinding({
    conversationId: MAIN,
    sourceChannel: "imessage",
    externalChatId: "chat-123",
  });
  guardianChatId = "chat-123";
  pendingWake = false;
  wakes.length = 0;
  wakeResult = { invoked: true, producedToolCalls: true };
});

describe("a schedule in proactive mode", () => {
  test("runs in the main conversation, on its model, and saves only the reply", async () => {
    const { id } = await createDueJob({ inferenceProfile: "cheap" });

    expect(await runDueSchedulesOnce()).toMatchObject({ completed: 1 });

    const [run] = getScheduleRuns(id);
    expect(run?.status).toBe("ok");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatchObject({
      conversationId: MAIN,
      cronRunId: run!.id,
      discardUnlessReply: true,
      saveOnlyReply: true,
      skipIfBusy: true,
    });
    expect(wakes[0]!.forceOverrideProfile).toBeUndefined();
    expect(wakes[0]!.hint).toStartWith("Write the briefing.\n\nIt is ");
  });

  test("has full access unless its permissions are limited", async () => {
    await createDueJob();
    await runDueSchedulesOnce();
    expect(wakes[0]!.allowedTools).toBeUndefined();

    const { id } = await createDueJob({
      capabilities: { tools: ["recall"], scripts: ["scripts/read-mail"] },
    });
    recordConversationToolSurface(MAIN, {
      tools: [],
      delegateIndependentTasks: true,
    });
    await runDueSchedulesOnce();
    const limits = {
      allowedTools: ["recall"],
      allowedScripts: ["scripts/read-mail"],
      toolGateMode: "execution",
      // Keeps the system prompt the user's own turns have cached.
      delegateIndependentTasks: true,
    };
    expect(wakes[1]).toMatchObject(limits);

    await runNow(id);
    expect(wakes[2]).toMatchObject(limits);
  });

  test("may use nothing when its permissions can't be read", async () => {
    await createDueJob({ capabilities: { tools: "recall" } });
    await runDueSchedulesOnce();
    expect(wakes[0]).toMatchObject({ allowedTools: [], allowedScripts: [] });
  });

  test("isn't started while the main conversation is in use", async () => {
    const { id, dueAt } = await createDueJob();
    pendingWake = true;

    expect(await runDueSchedulesOnce()).toMatchObject({ claimed: 0 });

    expect(wakes).toEqual([]);
    expect(getSchedule(id)?.nextRunAt).toBe(dueAt);
  });

  test.each<[string, WakeResult]>([
    [
      "the user writes while it runs",
      { invoked: true, producedToolCalls: false, droppedBy: "message" },
    ],
    [
      "the user got there first",
      { invoked: false, producedToolCalls: false, reason: "timeout" },
    ],
  ])("starts over when %s", async (_name, result) => {
    const { id, dueAt } = await createDueJob();
    wakeResult = result;

    expect(await runDueSchedulesOnce()).toMatchObject({ skipped: 1 });
    expect(getScheduleRuns(id)).toEqual([]);
    expect(getSchedule(id)).toMatchObject({ nextRunAt: dueAt, retryCount: 0 });

    wakeResult = { invoked: true, producedToolCalls: true };
    expect(await runDueSchedulesOnce()).toMatchObject({ completed: 1 });
    expect(wakes).toHaveLength(2);
  });

  test("is over for the day when the user stops it", async () => {
    const { id, dueAt } = await createDueJob();
    wakeResult = {
      invoked: false,
      producedToolCalls: false,
      reason: "run_error",
      droppedBy: "stop",
    };

    expect(await runDueSchedulesOnce()).toMatchObject({ completed: 1 });
    expect(getSchedule(id)!.nextRunAt).toBeGreaterThan(dueAt + 60_000);
  });

  test("retries a failed run", async () => {
    const { id } = await createDueJob();
    wakeResult = {
      invoked: false,
      producedToolCalls: false,
      reason: "run_error",
    };

    expect(await runDueSchedulesOnce()).toMatchObject({ failed: 1 });
    expect(getScheduleRuns(id)[0]).toMatchObject({
      status: "error",
      error: "The run failed (run_error).",
    });
    expect(getSchedule(id)!.nextRunAt).toBeLessThan(Date.now() + 120_000);
  });

  test("counts running out of time as a failure, even before it started", async () => {
    const { id } = await createDueJob();
    wakeResult = {
      invoked: false,
      producedToolCalls: false,
      reason: "timeout",
    };
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
      AbortSignal.abort(),
    );
    try {
      expect(await runDueSchedulesOnce()).toMatchObject({ failed: 1 });
    } finally {
      timeout.mockRestore();
    }
    expect(getScheduleRuns(id)[0]?.error).toStartWith("Stopped after ");
  });

  test("fails with a reason when there is no main conversation", async () => {
    const { id } = await createDueJob();
    guardianChatId = null;

    expect(await runDueSchedulesOnce()).toMatchObject({ failed: 1 });
    expect(getScheduleRuns(id)[0]?.error).toContain("no main conversation");
    expect(wakes).toEqual([]);
  });

  test("run now takes the same path, and says so when it can't run", async () => {
    const { id } = await createDueJob();
    await runNow(id);
    expect(wakes[0]).toMatchObject({
      conversationId: MAIN,
      saveOnlyReply: true,
    });
    expect(getScheduleRuns(id)[0]?.status).toBe("ok");

    wakeResult = {
      invoked: false,
      producedToolCalls: false,
      reason: "timeout",
    };
    expect(runNow(id)).rejects.toBeInstanceOf(ConflictError);
    expect(getScheduleRuns(id)).toHaveLength(1);
  });
});
