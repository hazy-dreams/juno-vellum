import { writeFileSync } from "node:fs";
import {
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  test,
} from "bun:test";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import type { WakeOptions, WakeResult } from "../../runtime/agent-wake.js";

const MAIN = "conv-main";
const SIDE = "conv-side";
const MAIN_CHAT = "chat-123";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

// Stored times only move forward, so every test gets its own two days.
let now = Date.UTC(2026, 0, 5, 18, 0, 0);

let guardianChatId: string | null = MAIN_CHAT;
let pendingWake = false;
let inFlightWork = false;
let diskIsFull = false;
let wake: (options: WakeOptions) => Promise<WakeResult>;
const wakes: WakeOptions[] = [];

const guardianDeliveryReader =
  await import("../../contacts/guardian-delivery-reader.js");
mock.module("../../contacts/guardian-delivery-reader.js", () => ({
  ...guardianDeliveryReader,
  getGuardianDelivery: async () =>
    guardianChatId ? [{ externalChatId: guardianChatId }] : [],
}));
const conversationRegistry =
  await import("../../daemon/conversation-registry.js");
mock.module("../../daemon/conversation-registry.js", () => ({
  ...conversationRegistry,
  findConversation: () =>
    inFlightWork ? { hasInFlightWork: () => true } : undefined,
}));
mock.module("../../daemon/disk-pressure-background-gate.js", () => ({
  checkDiskPressureBackgroundGate: () => ({
    action: diskIsFull ? "skip" : "allow",
  }),
  shouldLogDiskPressureBackgroundSkip: () => false,
  diskPressureBackgroundSkipLogFields: () => ({}),
}));
mock.module("../../runtime/agent-wake.js", () => ({
  hasPendingAgentWake: () => pendingWake,
  wakeAgentForOpportunity: (options: WakeOptions) => {
    wakes.push(options);
    return wake(options);
  },
}));

const { addMessage, createConversation } =
  await import("../../persistence/conversation-crud.js");
const { getDb } = await import("../../persistence/db-connection.js");
const { initializeDb } = await import("../../persistence/db-init.js");
const { upsertBinding } =
  await import("../../persistence/external-conversation-store.js");
const { clearLifecycleQuiesce, setLifecycleQuiesce } =
  await import("../../persistence/lifecycle-quiesce.js");
const { getWorkspacePromptPath } = await import("../../util/platform.js");
const { closeInterruptedHeartbeatRuns, listHeartbeatRuns } =
  await import("../heartbeat-run-store.js");
const { getNextHeartbeatAt, runDueHeartbeat, runHeartbeatNow } =
  await import("../heartbeat-service.js");

await initializeDb();

function writeInstructions(text: string): void {
  writeFileSync(getWorkspacePromptPath("HEARTBEAT.md"), text);
}

/** Adds a message `minutesAgo` minutes before now. */
async function say(
  role: "user" | "assistant",
  minutesAgo: number,
  metadata?: Record<string, unknown>,
  conversationId = MAIN,
): Promise<void> {
  setSystemTime(new Date(now - minutesAgo * MINUTE));
  await addMessage(conversationId, role, "hello", {
    metadata,
    skipIndexing: true,
  });
  setSystemTime(new Date(now));
}

beforeEach(() => {
  now += 2 * DAY;
  setSystemTime(new Date(now - DAY / 2));
  for (const table of [
    "heartbeat_runs",
    "messages",
    "external_conversation_bindings",
    "conversations",
  ]) {
    getDb().run(`DELETE FROM ${table}`);
  }
  createConversation({ id: MAIN });
  createConversation({ id: SIDE });
  setSystemTime(new Date(now));
  upsertBinding({
    conversationId: MAIN,
    sourceChannel: "imessage",
    externalChatId: MAIN_CHAT,
  });
  guardianChatId = MAIN_CHAT;
  pendingWake = false;
  inFlightWork = false;
  diskIsFull = false;
  wakes.length = 0;
  wake = async () => ({ invoked: true, producedToolCalls: false });
  setConfig("heartbeat", { enabled: true });
  setConfig("ui", { userTimezone: "America/New_York" });
  writeInstructions("_ a comment\nLook ahead.");
});

describe("when a heartbeat is due", () => {
  test("15 quiet minutes after the last message, whoever wrote it", async () => {
    await say("user", 20);
    await say("assistant", 14);
    expect(await getNextHeartbeatAt()).toBe(now + MINUTE);
    expect(await runDueHeartbeat()).toBe(false);
    expect(await runDueHeartbeat(now + MINUTE)).toBe(true);
  });

  test("the quiet time is a setting", async () => {
    setConfig("heartbeat", { enabled: true, quietMinutes: 30 });
    await say("user", 20);
    expect(await runDueHeartbeat()).toBe(false);
    expect(await runDueHeartbeat(now + 10 * MINUTE)).toBe(true);
  });

  test("once per message from the user, even if the assistant speaks up", async () => {
    await say("user", 20);
    expect(await runDueHeartbeat()).toBe(true);
    await say("assistant", 0);
    await say("user", 0, { automated: true });
    await say("user", 0, { backgroundEventSource: "email" });
    expect(await runDueHeartbeat(now + 60 * MINUTE)).toBe(false);

    await say("user", 0);
    expect(await runDueHeartbeat(now + 16 * MINUTE)).toBe(true);
    expect(wakes).toHaveLength(2);
  });

  test("a failed or interrupted one is not repeated", async () => {
    await say("user", 20);
    wake = async () => {
      throw new Error("model unavailable");
    };
    await expect(runDueHeartbeat()).rejects.toThrow("model unavailable");
    expect(listHeartbeatRuns()[0]).toMatchObject({
      status: "error",
      error: "model unavailable",
    });
    expect(await runDueHeartbeat(now + 60 * MINUTE)).toBe(false);

    await say("user", 0);
    let finish = () => {};
    wake = () =>
      new Promise((resolve) => {
        finish = () => resolve({ invoked: true, producedToolCalls: false });
      });
    const interrupted = runDueHeartbeat(now + 15 * MINUTE);
    while (wakes.length < 2) {
      await Promise.resolve();
    }
    setSystemTime(new Date(now + 60 * MINUTE));
    closeInterruptedHeartbeatRuns();
    expect(listHeartbeatRuns()).toContainEqual(
      expect.objectContaining({
        status: "error",
        error: "Process crashed or restarted during execution",
        finishedAt: now + 5 * MINUTE,
      }),
    );
    expect(await runDueHeartbeat(now + 15 * MINUTE)).toBe(false);
    finish();
    await interrupted;
  });

  test("other conversations never count", async () => {
    await say("user", 20);
    await say("user", 1, undefined, SIDE);
    expect(await runDueHeartbeat()).toBe(true);
    expect(wakes.map((options) => options.conversationId)).toEqual([MAIN]);
  });

  test.each([
    ["heartbeats are off", () => setConfig("heartbeat", {})],
    ["HEARTBEAT.md has no instructions", () => writeInstructions("_ off\n")],
    ["there is no main conversation", () => void (guardianChatId = null)],
  ])("never while %s", async (_reason, arrange) => {
    await say("user", 20);
    arrange();
    expect(await getNextHeartbeatAt()).toBeNull();
    expect(await runDueHeartbeat()).toBe(false);
    expect(wakes).toHaveLength(0);
  });

  test.each([
    [
      "the assistant or a helper is working in it",
      () => void (inFlightWork = true),
      () => void (inFlightWork = false),
    ],
    [
      "another wake is waiting",
      () => void (pendingWake = true),
      () => void (pendingWake = false),
    ],
    [
      "the disk is full",
      () => void (diskIsFull = true),
      () => void (diskIsFull = false),
    ],
    [
      "the assistant is about to restart",
      () => setLifecycleQuiesce(MINUTE),
      () => clearLifecycleQuiesce(),
    ],
  ])("waits while %s", async (_reason, block, unblock) => {
    await say("user", 20);
    block();
    expect(await runDueHeartbeat()).toBe(false);
    unblock();
    expect(await runDueHeartbeat()).toBe(true);
  });
});

describe("while the user stays away", () => {
  // A test starts at 1 PM in New York, on a day this returns times from.
  const at = (day: number, hour: number, minute = 0) =>
    now + day * DAY + (hour - 13) * 60 * MINUTE + minute * MINUTE;

  /** Moves the clock to `time` and runs the heartbeat if one is due. */
  async function runAt(time: number): Promise<boolean> {
    setSystemTime(new Date(time));
    return runDueHeartbeat(time);
  }

  /** The user's last message was at `time` and got its heartbeat. */
  async function lastHeardFrom(time: number): Promise<void> {
    await say("user", (now - time) / MINUTE);
    expect(await runAt(time + 15 * MINUTE)).toBe(true);
  }

  test.each([
    ["24 hours later", 13, 0, 13, 15],
    ["at 9:30 AM after an early morning", 7, 0, 9, 30],
    ["by 4 PM after an evening", 20, 0, 16, 0],
  ])(
    "the next one is a day later: %s",
    async (_name, hour, minute, dueHour, dueMinute) => {
      await lastHeardFrom(at(0, hour, minute));
      const due = at(1, dueHour, dueMinute);
      expect(await getNextHeartbeatAt()).toBe(due);
      expect(await runAt(due - MINUTE)).toBe(false);
      expect(await runAt(due)).toBe(true);
      expect(await runAt(due + MINUTE)).toBe(false);
    },
  );

  test("one that was missed waits for daytime", async () => {
    await lastHeardFrom(at(0, 13));
    expect(await runAt(at(1, 16, 30))).toBe(false);
    expect(await runAt(at(2, 9, 29))).toBe(false);
    expect(await runAt(at(2, 9, 30))).toBe(true);
  });

  test("it still waits for the conversation to go quiet", async () => {
    await lastHeardFrom(at(0, 13));
    await say("assistant", (now - at(1, 13, 10)) / MINUTE);
    expect(await runAt(at(1, 13, 24))).toBe(false);
    expect(await runAt(at(1, 13, 25))).toBe(true);
  });

  test("they stop a week after the user's last message", async () => {
    await lastHeardFrom(at(0, 13));
    const days: number[] = [];
    for (let day = 1; day <= 10; day++) {
      if (await runAt(at(day, 16))) {
        days.push(day);
      }
    }
    expect(days).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await getNextHeartbeatAt()).toBeNull();
  });

  test("one missed on the last day doesn't run after the week is over", async () => {
    await lastHeardFrom(at(0, 13));
    expect(await runAt(at(7, 13, 1))).toBe(false);
    expect(await runAt(at(7, 13))).toBe(true);
  });
});

describe("a heartbeat", () => {
  test("gets the instructions and the user's time, and is dropped unless it ends with a message", async () => {
    await say("user", 20);
    await runDueHeartbeat();
    const [options] = wakes;
    expect(options).toMatchObject({
      conversationId: MAIN,
      hintRole: "user",
      suppressWakeSurface: true,
      discardUnlessReply: true,
      clientless: true,
    });
    expect(options!.hint).toStartWith("Look ahead.\n\n");
    expect(options!.hint).toContain("13:00:00 -05:00 (America/New_York)");
    expect(listHeartbeatRuns()).toMatchObject([
      { status: "ok", conversationId: MAIN },
    ]);
  });

  test("is recorded as timed out when it hits the time limit", async () => {
    await say("user", 20);
    const limit = new AbortController();
    const realTimeout = AbortSignal.timeout;
    const limits: number[] = [];
    AbortSignal.timeout = (ms) => {
      limits.push(ms);
      return limit.signal;
    };
    try {
      wake = async (options) => {
        limit.abort();
        expect(options.signal?.aborted).toBe(true);
        return {
          invoked: false,
          producedToolCalls: false,
          reason: "run_error",
        };
      };
      await runDueHeartbeat();
    } finally {
      AbortSignal.timeout = realTimeout;
    }
    expect(limits).toEqual([5 * MINUTE]);
    expect(listHeartbeatRuns()[0]!.status).toBe("timeout");
  });
});

test("running one by hand doesn't use up the message's own heartbeat", async () => {
  await say("user", 20);
  setConfig("heartbeat", {});
  expect(await runHeartbeatNow()).toBe(true);
  expect(await runHeartbeatNow()).toBe(true);
  setConfig("heartbeat", { enabled: true });
  expect(await runDueHeartbeat()).toBe(true);
});
