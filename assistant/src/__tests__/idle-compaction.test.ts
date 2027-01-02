import { beforeEach, describe, expect, mock, test } from "bun:test";

import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../daemon/trust-context.js";

interface Row {
  id: string;
  lastMessageAt: number | null;
  updatedAt: number;
  contextCompactedAt: number | null;
}

const MAIN = "conv-main";
let row: Row | null = null;
mock.module("../persistence/main-conversation-store.js", () => ({
  getMainConversationId: () => row?.id ?? null,
}));
mock.module("../persistence/conversation-crud.js", () => ({
  getConversation: (id: string) => (id === row?.id ? row : null),
}));

class FakeConversation {
  fill = 0;
  /** What it fills once the owner's history is loaded, when that isn't yet. */
  loadedFill: number | null = null;
  busy = false;
  claimLost = false;
  compactCalls = 0;
  released: number[] = [];
  drained = 0;
  activity: string[] = [];
  emitActivityState(phase: string, reason: string) {
    this.activity.push(`${phase}:${reason}`);
  }
  contextFill() {
    return this.fill;
  }
  async ensureActorScopedHistory() {
    this.fill = this.loadedFill ?? this.fill;
  }
  hasInFlightWork() {
    return this.busy;
  }
  async acquireProcessingFenced() {
    return this.claimLost ? null : 7;
  }
  releaseProcessing(owner: number) {
    this.released.push(owner);
    return true;
  }
  async kickDrainQueue() {
    this.drained++;
  }
  async forceCompact() {
    this.compactCalls++;
    return {
      compacted: true,
      previousEstimatedInputTokens: 200_000,
      estimatedInputTokens: 90_000,
    };
  }
}

let conversation: FakeConversation;
const loads: unknown[] = [];
mock.module("../daemon/conversation-store.js", () => ({
  getConversationIfExists: async (id: string, options: unknown) => {
    loads.push({ id, options });
    return conversation;
  },
}));

const { getConfig } = await import("../config/loader.js");
const { runIdleCompaction, CHECK_INTERVAL_MS, QUIET_MS } =
  await import("../daemon/idle-compaction.js");
const { CLAUDE_CACHE_MS } =
  await import("../agent/claude-sdk/session-prefix.js");

const NOW = 1_800_000_000_000;
const MIN_FILL = 0.65;

function setMain(quietFor: number, fill: number, extra?: Partial<Row>) {
  row = {
    id: MAIN,
    lastMessageAt: NOW - quietFor,
    updatedAt: NOW - quietFor,
    contextCompactedAt: null,
    ...extra,
  };
  conversation = new FakeConversation();
  conversation.fill = fill;
  return conversation;
}

const { idle } = getConfig().compaction;

describe("runIdleCompaction", () => {
  beforeEach(async () => {
    row = null;
    loads.length = 0;
    // Each test starts unsettled: a new threshold forgets the last one.
    setMain(0, 0);
    idle.threshold = 0.5;
    await runIdleCompaction(NOW);
    idle.threshold = MIN_FILL;
    await runIdleCompaction(NOW);
  });

  test("compacts the main conversation once quiet and full enough, then releases and drains", async () => {
    const c = setMain(QUIET_MS, MIN_FILL);
    expect(await runIdleCompaction(NOW)).toBe(true);
    expect(c.compactCalls).toBe(1);
    expect(c.released).toEqual([7]);
    expect(c.drained).toBe(1);
  });

  test("reads it with the owner's history, even if it was loaded without", async () => {
    const c = setMain(QUIET_MS, 0);
    c.loadedFill = MIN_FILL;
    expect(await runIdleCompaction(NOW)).toBe(true);
    expect(loads).toEqual([
      { id: MAIN, options: { trustContext: INTERNAL_GUARDIAN_TRUST_CONTEXT } },
    ]);
  });

  test("does nothing without a main conversation", async () => {
    row = null;
    expect(await runIdleCompaction(NOW)).toBe(false);
    expect(loads).toEqual([]);
  });

  test("does nothing while it is turned off", async () => {
    const c = setMain(QUIET_MS, MIN_FILL);
    try {
      idle.enabled = false;
      expect(await runIdleCompaction(NOW)).toBe(false);
    } finally {
      idle.enabled = true;
    }
    expect(c.compactCalls).toBe(0);
    expect(await runIdleCompaction(NOW)).toBe(true);
  });

  test("looks again at a conversation it left when the setting is lowered", async () => {
    setMain(QUIET_MS, 0.4);
    expect(await runIdleCompaction(NOW)).toBe(false);
    idle.threshold = 0.41;
    expect(await runIdleCompaction(NOW)).toBe(false);
    idle.threshold = 0.4;
    expect(await runIdleCompaction(NOW)).toBe(true);
  });

  test("leaves a conversation that was active recently", async () => {
    setMain(QUIET_MS - 1, MIN_FILL);
    expect(await runIdleCompaction(NOW)).toBe(false);
    expect(loads).toEqual([]);
  });

  test("leaves a conversation that still has room, and gives it back", async () => {
    const c = setMain(QUIET_MS, MIN_FILL - 0.01);
    expect(await runIdleCompaction(NOW)).toBe(false);
    expect(c.compactCalls).toBe(0);
    expect(c.released).toEqual([7]);
    expect(c.drained).toBe(1);
  });

  test("skips a conversation already compacted since its last message", async () => {
    setMain(QUIET_MS, MIN_FILL, { contextCompactedAt: NOW - QUIET_MS + 1 });
    expect(await runIdleCompaction(NOW)).toBe(false);
    expect(loads).toEqual([]);
  });

  test("runs while Claude can still reread the conversation from its cache", () => {
    expect(QUIET_MS + CHECK_INTERVAL_MS).toBeLessThan(CLAUDE_CACHE_MS);
  });

  test("looks at the conversation once per quiet stretch", async () => {
    const c = setMain(QUIET_MS, MIN_FILL - 0.01);
    expect(await runIdleCompaction(NOW)).toBe(false);
    c.fill = MIN_FILL;
    expect(await runIdleCompaction(NOW)).toBe(false);

    // A new message starts a new quiet stretch.
    row!.lastMessageAt = NOW + 1;
    expect(await runIdleCompaction(NOW + 1 + QUIET_MS)).toBe(true);
  });

  test("comes back to a conversation that was busy", async () => {
    const c = setMain(QUIET_MS, MIN_FILL);
    c.busy = true;
    expect(await runIdleCompaction(NOW)).toBe(false);
    c.busy = false;
    c.claimLost = true;
    expect(await runIdleCompaction(NOW)).toBe(false);
    expect(c.released).toEqual([]);
    c.claimLost = false;
    expect(await runIdleCompaction(NOW)).toBe(true);
  });

  test("releases the claim when compaction throws, and doesn't try again", async () => {
    const c = setMain(QUIET_MS, MIN_FILL);
    c.forceCompact = async () => {
      throw new Error("summary failed");
    };
    await expect(runIdleCompaction(NOW)).rejects.toThrow("summary failed");
    expect(c.released).toEqual([7]);
    expect(c.drained).toBe(1);
    expect(c.activity.at(-1)).toBe("idle:message_complete");
    expect(await runIdleCompaction(NOW)).toBe(false);
  });

  test("shows that it is compacting only while it is", async () => {
    const c = setMain(QUIET_MS, MIN_FILL);
    const compact = c.forceCompact.bind(c);
    c.forceCompact = async () => {
      expect(c.activity).toEqual(["thinking:context_compacting"]);
      return compact();
    };
    await runIdleCompaction(NOW);
    expect(c.activity).toEqual([
      "thinking:context_compacting",
      "idle:message_complete",
    ]);
  });
});
