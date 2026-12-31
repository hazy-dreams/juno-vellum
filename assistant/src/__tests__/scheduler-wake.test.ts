import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

const mockWakeAgentForOpportunity = mock(
  (): Promise<{
    invoked: boolean;
    producedToolCalls: boolean;
    reason?: string;
  }> => Promise.resolve({ invoked: true, producedToolCalls: false }),
);
mock.module("../runtime/agent-wake.js", () => ({
  hasPendingAgentWake: () => false,
  wakeAgentForOpportunity: mockWakeAgentForOpportunity,
}));

const mockProcessMessage = mock((..._args: unknown[]) => Promise.resolve());
mock.module("../daemon/process-message.js", () => ({
  processMessage: mockProcessMessage,
}));

import type { Conversation } from "../daemon/conversation.js";
import {
  deleteConversation,
  setConversation,
} from "../daemon/conversation-registry.js";
import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../daemon/trust-context.js";
import { trackWaitingChannelTurn } from "../daemon/waiting-channel-turns.js";
import {
  createConversation,
  setConversationOriginChannelIfUnset,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { resolveDefaultScheduleInferenceProfile } from "../schedule/inference-profile.js";
import { recoverStaleSchedules } from "../schedule/schedule-recovery.js";
import {
  cancelSchedule,
  createOwnerDeferredWake,
  createSchedule,
  getSchedule,
} from "../schedule/schedule-store.js";
import {
  runDueSchedulesOnce,
  startScheduler,
  stopScheduler,
} from "../schedule/scheduler.js";
import { setConfig } from "./helpers/set-config.js";

setConfig("llm", {
  activeProfile: "profile-a",
  profiles: {
    "profile-a": {
      source: "user",
      provider: "anthropic",
      model: "claude-sonnet-4-6",
    },
  },
});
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

describe("scheduler wake mode", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM cron_runs");
    db.run("DELETE FROM cron_jobs");
    db.run("DELETE FROM task_runs");
    db.run("DELETE FROM tasks");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    mockWakeAgentForOpportunity.mockClear();
    mockProcessMessage.mockClear();
  });

  test("wake schedule calls wakeAgentForOpportunity with correct args", async () => {
    // GIVEN a one-shot wake schedule targeting a local conversation
    createConversation({ id: "conv-xyz" });
    const schedule = await createOwnerDeferredWake({
      conversationId: "conv-xyz",
      hint: "Check back on this",
      fireAt: Date.now() - 1000,
      name: "Wake Test",
    });
    forceScheduleDue(schedule.id);

    // WHEN the scheduler fires
    await runDueSchedulesOnce();

    // THEN wakeAgentForOpportunity is called with the correct arguments,
    // including the target conversation's guardian resting trust, which the
    // resumed turn runs under.
    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    expect(mockWakeAgentForOpportunity).toHaveBeenCalledWith({
      conversationId: "conv-xyz",
      hint: "Check back on this",
      source: "defer",
      persistTriggerAsEvent: true,
      skipIfBusy: true,
      trustContext: INTERNAL_GUARDIAN_TRUST_CONTEXT,
      // Schedules pin the default profile at creation, and the woken turn runs
      // under it.
      forceOverrideProfile: resolveDefaultScheduleInferenceProfile()!,
    });

    // AND processMessage is never called (wake mode doesn't use it)
    expect(mockProcessMessage).not.toHaveBeenCalled();
  });

  test("a wake on a remote-channel conversation carries no elevated trust", async () => {
    // GIVEN a wake schedule whose target conversation originated on a remote
    // channel, so no resting trust can be reconstructed for it
    createConversation({ id: "conv-telegram" });
    setConversationOriginChannelIfUnset("conv-telegram", "telegram");
    const schedule = await createSchedule({
      name: "Remote Wake",
      message: "Follow up",
      mode: "wake",
      wakeConversationId: "conv-telegram",
      nextRunAt: Date.now() - 1000,
    });
    forceScheduleDue(schedule.id);

    // WHEN the scheduler fires
    await runDueSchedulesOnce();

    // THEN the wake runs with no trust context at all, so the turn resolves the
    // fail-closed `unknown` class and sensitive tools stay denied
    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    expect(mockWakeAgentForOpportunity).toHaveBeenCalledWith({
      conversationId: "conv-telegram",
      hint: "Follow up",
      source: "defer",
      persistTriggerAsEvent: true,
      skipIfBusy: true,
      forceOverrideProfile: resolveDefaultScheduleInferenceProfile()!,
    });
  });

  test("missing wakeConversationId logs warning and completes (not fails)", async () => {
    // GIVEN a one-shot wake schedule WITHOUT a conversation ID
    // We need to create it with a wakeConversationId first (validation requires it),
    // then clear it at the DB level to simulate a missing value at runtime.
    const schedule = await createSchedule({
      name: "Wake No Conv",
      message: "Missing conv",
      mode: "wake",
      wakeConversationId: "conv-placeholder",
      nextRunAt: Date.now() - 1000,
    });
    getRawDb().run(
      "UPDATE cron_jobs SET wake_conversation_id = NULL WHERE id = ?",
      [schedule.id],
    );
    forceScheduleDue(schedule.id);

    // WHEN the scheduler fires
    await runDueSchedulesOnce();

    // THEN wakeAgentForOpportunity is NOT called
    expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();

    // AND the one-shot is completed (not failed) — check status is 'fired' not 'cancelled'
    const row = getRawDb()
      .query("SELECT status FROM cron_jobs WHERE id = ?")
      .get(schedule.id) as { status: string } | null;
    expect(row?.status).toBe("fired");
  });

  test("successful wake marks one-shot as completed", async () => {
    // GIVEN a one-shot wake schedule
    mockWakeAgentForOpportunity.mockResolvedValueOnce({
      invoked: true,
      producedToolCalls: false,
    });

    const schedule = await createSchedule({
      name: "Wake Complete",
      message: "Should complete",
      mode: "wake",
      wakeConversationId: "conv-abc",
      nextRunAt: Date.now() - 1000,
    });
    forceScheduleDue(schedule.id);

    // WHEN the scheduler fires
    await runDueSchedulesOnce();

    // THEN the one-shot is marked as completed (status = 'fired')
    const row = getRawDb()
      .query("SELECT status FROM cron_jobs WHERE id = ?")
      .get(schedule.id) as { status: string } | null;
    expect(row?.status).toBe("fired");
  });

  test("failed wake marks one-shot as failed", async () => {
    // GIVEN a one-shot wake schedule where wakeAgentForOpportunity throws
    mockWakeAgentForOpportunity.mockRejectedValueOnce(new Error("Wake failed"));

    const schedule = await createSchedule({
      name: "Wake Fail",
      message: "Should fail",
      mode: "wake",
      wakeConversationId: "conv-fail",
      nextRunAt: Date.now() - 1000,
    });
    forceScheduleDue(schedule.id);

    // WHEN the scheduler fires
    await runDueSchedulesOnce();

    // THEN the one-shot is reverted to 'active' for retry (failOneShot behavior)
    const row = getRawDb()
      .query("SELECT status FROM cron_jobs WHERE id = ?")
      .get(schedule.id) as { status: string } | null;
    expect(row?.status).toBe("active");
  });

  describe("in a busy conversation", () => {
    let release = () => {};
    const makeBusy = () => {
      release = trackWaitingChannelTurn("conv-busy", {
        trust: INTERNAL_GUARDIAN_TRUST_CONTEXT,
        isSenderMessage: true,
      });
    };
    const leaveMessageUnanswered = () => {
      setConversation("conv-busy", {
        hasUnansweredMessages: () => true,
      } as Conversation);
      release = () => void deleteConversation("conv-busy");
    };
    afterEach(() => release());

    async function createDueWake(cronExpression: string | null) {
      const { id } = await createSchedule({
        name: "Wake Busy",
        message: "Still wanted",
        mode: "wake",
        wakeConversationId: "conv-busy",
        ...(cronExpression
          ? { cronExpression }
          : { nextRunAt: Date.now() - 1000 }),
      });
      forceScheduleDue(id);
      return id;
    }

    test.each([
      ["a channel turn", makeBusy],
      ["an unanswered message", leaveMessageUnanswered],
    ])("a wake stays due behind %s, then runs once", async (_, occupy) => {
      occupy();
      const id = await createDueWake(null);
      for (let i = 0; i < 30; i++) {
        expect((await runDueSchedulesOnce()).claimed).toBe(0);
      }
      release();
      await runDueSchedulesOnce();
      await runDueSchedulesOnce();

      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
      expect(getSchedule(id)?.status).toBe("fired");
    });

    test("a waiting wake can be cancelled", async () => {
      makeBusy();
      const id = await createDueWake(null);
      await runDueSchedulesOnce();

      expect(await cancelSchedule(id)).toBe(true);
      release();
      await runDueSchedulesOnce();
      expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
    });

    test("two wakes for one conversation don't start together", async () => {
      await createDueWake(null);
      await createDueWake(null);

      expect((await runDueSchedulesOnce()).claimed).toBe(1);
      expect((await runDueSchedulesOnce()).claimed).toBe(1);
    });

    test("losing the conversation as it starts gives the job back unless it was cancelled", async () => {
      const id = await createDueWake("0 9 * * *");
      const busy = {
        invoked: false,
        producedToolCalls: false,
        reason: "timeout",
      };
      mockWakeAgentForOpportunity.mockResolvedValueOnce(busy);
      await runDueSchedulesOnce();
      expect(getSchedule(id)).toMatchObject({ enabled: true, retryCount: 0 });
      expect(getSchedule(id)!.nextRunAt).toBeLessThan(Date.now());

      mockWakeAgentForOpportunity.mockImplementationOnce(async () => {
        await cancelSchedule(id);
        return busy;
      });
      await runDueSchedulesOnce();
      expect(getSchedule(id)?.enabled).toBe(false);
    });
  });

  test("a recurring wake cut off by a shutdown is retried soon after the restart", async () => {
    const { id } = await createSchedule({
      name: "Daily",
      cronExpression: "0 9 * * *",
      message: "Check",
      mode: "wake",
      wakeConversationId: "conv-daily",
    });
    forceScheduleDue(id);
    mockWakeAgentForOpportunity.mockImplementationOnce(async () => {
      stopScheduler();
      return { invoked: true, producedToolCalls: false };
    });
    try {
      await runDueSchedulesOnce();
      await recoverStaleSchedules();

      expect(getSchedule(id)!.nextRunAt).toBeLessThan(Date.now() + 5 * 60_000);
    } finally {
      startScheduler().stop();
    }
  });
});
