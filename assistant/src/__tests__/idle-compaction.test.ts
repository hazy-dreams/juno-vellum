import { beforeEach, describe, expect, mock, test } from "bun:test";

interface Row {
  id: string;
  lastMessageAt: number | null;
  updatedAt: number;
  contextCompactedAt: number | null;
}

let rows: Row[] = [];
const listFilters: unknown[] = [];
mock.module("../persistence/conversation-queries.js", () => ({
  listConversations: (filter: unknown) => {
    listFilters.push(filter);
    return rows;
  },
}));

class FakeConversation {
  fill = 0;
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
  getMessages() {
    return [];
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

const conversations = new Map<string, FakeConversation>();
mock.module("../daemon/conversation-store.js", () => ({
  getConversationIfExists: async (id: string) => conversations.get(id) ?? null,
}));

const { getConfig } = await import("../config/loader.js");
const { runIdleCompaction, CHECK_INTERVAL_MS, QUIET_MS } =
  await import("../daemon/idle-compaction.js");
const { CLAUDE_CACHE_MS } =
  await import("../agent/claude-sdk/session-prefix.js");

const NOW = 1_800_000_000_000;
const MIN_FILL = 0.65;

function add(id: string, quietFor: number, fill: number, extra?: Partial<Row>) {
  rows.push({
    id,
    lastMessageAt: NOW - quietFor,
    updatedAt: NOW - quietFor,
    contextCompactedAt: null,
    ...extra,
  });
  const conversation = new FakeConversation();
  conversation.fill = fill;
  conversations.set(id, conversation);
  return conversation;
}

describe("runIdleCompaction", () => {
  beforeEach(() => {
    rows = [];
    listFilters.length = 0;
    conversations.clear();
  });

  test("only lists iMessage conversations", async () => {
    await runIdleCompaction(NOW);
    expect(listFilters).toEqual([{ originChannel: "imessage" }]);
  });

  test("compacts a conversation quiet long enough and full enough, then releases and drains", async () => {
    const c = add("quiet-big", QUIET_MS, MIN_FILL);
    expect(await runIdleCompaction(NOW)).toEqual(["quiet-big"]);
    expect(c.compactCalls).toBe(1);
    expect(c.released).toEqual([7]);
    expect(c.drained).toBe(1);
  });

  test("does nothing while it is turned off", async () => {
    const c = add("off", QUIET_MS, MIN_FILL);
    const { idle } = getConfig().compaction;
    try {
      idle.enabled = false;
      expect(await runIdleCompaction(NOW)).toEqual([]);
    } finally {
      idle.enabled = true;
    }
    expect(c.compactCalls).toBe(0);
    expect(await runIdleCompaction(NOW)).toEqual(["off"]);
  });

  test("waits for the conversation to fill as far as the setting says", async () => {
    const { idle } = getConfig().compaction;
    try {
      idle.threshold = 0.4;
      add("below", QUIET_MS, 0.39);
      add("at", QUIET_MS, 0.4);
      expect(await runIdleCompaction(NOW)).toEqual(["at"]);
    } finally {
      idle.threshold = MIN_FILL;
    }
  });

  test("looks again at a skipped conversation when the setting is lowered", async () => {
    const { idle } = getConfig().compaction;
    add("skipped", QUIET_MS, 0.5);
    expect(await runIdleCompaction(NOW)).toEqual([]);
    try {
      idle.threshold = 0.4;
      expect(await runIdleCompaction(NOW)).toEqual(["skipped"]);
    } finally {
      idle.threshold = MIN_FILL;
    }
  });

  test("leaves a conversation that was active recently", async () => {
    const c = add("recent", QUIET_MS - 1, MIN_FILL);
    expect(await runIdleCompaction(NOW)).toEqual([]);
    expect(c.compactCalls).toBe(0);
  });

  test("leaves a conversation that still has room", async () => {
    const c = add("small", QUIET_MS, MIN_FILL - 0.01);
    expect(await runIdleCompaction(NOW)).toEqual([]);
    expect(c.compactCalls).toBe(0);
  });

  test("skips a conversation already compacted since its last message", async () => {
    const c = add("done", QUIET_MS, MIN_FILL, {
      contextCompactedAt: NOW - QUIET_MS + 1,
    });
    expect(await runIdleCompaction(NOW)).toEqual([]);
    expect(c.compactCalls).toBe(0);
  });

  test("runs while Claude can still reread the conversation from its cache", () => {
    expect(QUIET_MS + CHECK_INTERVAL_MS).toBeLessThan(CLAUDE_CACHE_MS);
  });

  test("looks at a conversation once per quiet stretch", async () => {
    const small = add("small-once", QUIET_MS, MIN_FILL - 0.01);
    const failing = add("fails-once", QUIET_MS, MIN_FILL);
    let attempts = 0;
    failing.forceCompact = async () => {
      attempts++;
      throw new Error("summary failed");
    };
    await expect(runIdleCompaction(NOW)).rejects.toThrow("summary failed");

    small.fill = MIN_FILL;
    expect(await runIdleCompaction(NOW)).toEqual([]);
    expect(small.compactCalls).toBe(0);
    expect(attempts).toBe(1);

    // A new message starts a new quiet stretch.
    rows[0]!.lastMessageAt = NOW + 1;
    expect(await runIdleCompaction(NOW + 1 + QUIET_MS)).toEqual(["small-once"]);
    expect(attempts).toBe(1);
  });

  test("comes back to a conversation that was busy", async () => {
    const c = add("busy-then-free", QUIET_MS, MIN_FILL);
    c.busy = true;
    await runIdleCompaction(NOW);
    c.busy = false;
    c.claimLost = true;
    await runIdleCompaction(NOW);
    c.claimLost = false;
    expect(await runIdleCompaction(NOW)).toEqual(["busy-then-free"]);
  });

  test("skips a busy conversation and one whose claim is lost", async () => {
    const busy = add("busy", QUIET_MS, MIN_FILL);
    busy.busy = true;
    const raced = add("raced", QUIET_MS, MIN_FILL);
    raced.claimLost = true;
    expect(await runIdleCompaction(NOW)).toEqual([]);
    expect(busy.compactCalls + raced.compactCalls).toBe(0);
    expect(raced.released).toEqual([]);
  });

  test("releases the claim when compaction throws", async () => {
    const c = add("throws", QUIET_MS, MIN_FILL);
    c.forceCompact = async () => {
      throw new Error("summary failed");
    };
    await expect(runIdleCompaction(NOW)).rejects.toThrow("summary failed");
    expect(c.released).toEqual([7]);
    expect(c.drained).toBe(1);
    expect(c.activity.at(-1)).toBe("idle:message_complete");
  });

  test("shows that it is compacting only while it is", async () => {
    const c = add("shown", QUIET_MS, MIN_FILL);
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
