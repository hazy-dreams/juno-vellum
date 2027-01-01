import { describe, expect, mock, test } from "bun:test";

import type { ClaudeSessionCompaction } from "../agent/claude-sdk/compact.js";
import { Conversation } from "../daemon/conversation.js";
import { formatCleanResult } from "../daemon/conversation-process.js";
import { resolveStoredMessageText } from "../i18n/index.js";
import type { Message } from "../providers/types.js";

const history: Message[] = [
  { role: "user", content: [{ type: "text", text: "Hello" }] },
  { role: "assistant", content: [{ type: "text", text: "Hi" }] },
];

/** `forceCompact` over a stand-in for the state it reads. */
function compacting(claude: ClaudeSessionCompaction | null) {
  const result = { compacted: true };
  const runCompaction = mock(
    async (_force: boolean, _sizing?: unknown, _opts?: unknown) => result,
  );
  const compactClaudeSession = mock(async (_options?: unknown) => claude);
  const self = {
    compactOpenAISession: async () => null,
    compactClaudeSession,
    runCompaction,
    runUserCompaction: (run: () => Promise<unknown>) => run(),
  };
  return {
    result,
    runCompaction,
    compactClaudeSession,
    forceCompact: () =>
      Conversation.prototype.forceCompact.call(self as unknown as Conversation),
  };
}

describe("Conversation.forceCompact", () => {
  test("saves Claude's own summary in a Claude chat", async () => {
    const claude = compacting({ summary: "Claude's summary", keepFrom: 1 });

    expect(await claude.forceCompact()).toBe(claude.result as never);
    expect(claude.runCompaction).toHaveBeenCalledWith(true, undefined, {
      fixedTailStartIndex: 1,
      harnessSummary: "Claude's summary",
    });
  });

  test("runs Vellum's compactor when Claude has nothing to compact", async () => {
    const native = compacting(null);

    await native.forceCompact();
    expect(native.runCompaction).toHaveBeenCalledWith(
      true,
      undefined,
      undefined,
    );
  });
});

describe("Conversation.claimCompactionNotice", () => {
  /** A real conversation's activity and compaction code over stubbed work. */
  function conversationCompacting(run: (self: Conversation) => Promise<void>) {
    const self: Conversation = Object.assign(
      Object.create(Conversation.prototype),
      {
        messages: history,
        activityVersion: 0,
        compaction: "none",
        emit: () => {},
        openaiContextTokens: () => 1,
        emitContextWindowUsage: () => {},
        compactOpenAISession: async () => {
          await run(self);
          return { compacted: false };
        },
      },
    );
    return self;
  }

  test("is true once per compaction and never outside one", async () => {
    const claims: boolean[] = [];
    const conversation = conversationCompacting(async (self) => {
      claims.push(self.claimCompactionNotice(), self.claimCompactionNotice());
    });
    expect(conversation.claimCompactionNotice()).toBe(false);

    for (let pass = 0; pass < 2; pass++) {
      conversation.emitActivityState("thinking", "context_compacting");
      await conversation.forceCompact();
      expect(conversation.claimCompactionNotice()).toBe(false);
    }
    expect(claims).toEqual([true, false, true, false]);
  });

  test("is false after a compaction that failed", async () => {
    const conversation = conversationCompacting(async () => {
      throw new Error("summary failed");
    });
    conversation.emitActivityState("thinking", "context_compacting");
    await expect(conversation.forceCompact()).rejects.toThrow("summary failed");
    expect(conversation.claimCompactionNotice()).toBe(false);
  });

  test("is false once the turn that is compacting was stopped", () => {
    const conversation = conversationCompacting(async () => {});
    conversation.abortController = new AbortController();
    conversation.emitActivityState("thinking", "context_compacting");
    conversation.abortController.abort();
    expect(conversation.claimCompactionNotice()).toBe(false);
  });

  test("is false once a turn that compacted moves on", () => {
    const conversation = conversationCompacting(async () => {});
    conversation.emitActivityState("thinking", "context_compacting");
    conversation.emitActivityState("thinking", "thinking_delta");
    expect(conversation.claimCompactionNotice()).toBe(false);
  });
});

describe("Conversation.compactClaudeSession", () => {
  test("leaves conversations on other models to Vellum's compactor", async () => {
    const self = {
      resolveSizingWindow: () => ({
        effectiveContextWindow: { harness: null },
      }),
    };
    const compact = (
      Conversation.prototype as unknown as {
        compactClaudeSession: () => Promise<ClaudeSessionCompaction | null>;
      }
    ).compactClaudeSession;

    expect(await compact.call(self)).toBeNull();
  });
});

describe("Conversation.forceClean", () => {
  function cleaning(compactsItself: boolean) {
    const self = {
      compactsItself: () => compactsItself,
      calculateTokens: async () => 1_234,
      contextWindowManager: { maxInputTokens: 200_000 },
      messages: history,
      conversationId: "conv-clean",
    };
    return {
      self,
      forceClean: () =>
        Conversation.prototype.forceClean.call(self as unknown as Conversation),
    };
  }

  test("leaves a Claude chat untouched, since Claude manages its context", async () => {
    const claude = cleaning(true);

    expect(await claude.forceClean()).toEqual({
      previousEstimatedInputTokens: 1_234,
      estimatedInputTokens: 1_234,
      maxInputTokens: 200_000,
      preservedMessages: 2,
      selfManaged: true,
    });
    expect(claude.self.messages).toBe(history);
  });

  test("stores why nothing was cleaned as a translatable key", () => {
    expect(
      formatCleanResult({
        previousEstimatedInputTokens: 1_234,
        estimatedInputTokens: 1_234,
        maxInputTokens: 200_000,
        preservedMessages: 2,
        selfManaged: true,
      }),
    ).toBe("conversation.clean.selfManaged");
    expect(
      resolveStoredMessageText("conversation.clean.selfManaged", "es"),
    ).toBe(
      "No hay nada que limpiar. El modelo gestiona su propio contexto en esta conversación; usa /compact para compactarlo.",
    );
  });
});
