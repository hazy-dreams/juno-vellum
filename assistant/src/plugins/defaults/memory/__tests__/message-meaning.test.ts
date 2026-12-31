import { beforeEach, describe, expect, mock, test } from "bun:test";

/** What the index holds: the text behind each vector, by message. */
const stored = new Map<string, string[]>();
let embedded: string[] = [];
let collectionExists = true;
let selectedModel = "Xenova/bge-small-en-v1.5";
let asked: Array<{ provider: string; vectorSize: number }> = [];
let duringEmbed: () => void = () => {};

const actualDenseIndex =
  await import("../../../../persistence/embeddings/messages-dense-index.js");
mock.module(
  "../../../../persistence/embeddings/messages-dense-index.js",
  () => ({
    ...actualDenseIndex,
    getMessagesDenseIndex: () => ({
      ensureCollection: async () => {
        if (!collectionExists) {
          collectionExists = true;
          resetMessageCursorCheckpoint(
            ...actualDenseIndex.MESSAGES_DENSE_CURSOR_KEYS,
          );
        }
      },
      search: async () => [{ messageId: "m1", piece: 0, score: 0.8 }],
      storedMessageIds: async (ids: string[]) =>
        new Set(ids.filter((id) => stored.has(id))),
      replaceMessage: async (id: string, _conv: string, texts: string[]) => {
        if (!collectionExists) {
          return false;
        }
        if (texts.length > 0) {
          stored.set(id, texts);
        } else {
          stored.delete(id);
        }
        return true;
      },
      deleteByMessageId: async (id: string) => {
        stored.delete(id);
      },
      dropUntilCatchUp:
        actualDenseIndex.MessagesDenseIndex.prototype.dropUntilCatchUp,
    }),
  }),
);

const actualBackend =
  await import("../../../../persistence/embeddings/embedding-backend.js");
mock.module("../../../../persistence/embeddings/embedding-backend.js", () => ({
  ...actualBackend,
  selectEmbeddingBackend: async () => ({
    backend: { provider: "local", model: selectedModel },
  }),
  embedWithBackend: async (config: AssistantConfig, texts: string[]) => {
    asked.push({
      provider: config.memory.embeddings.provider,
      vectorSize: config.memory.qdrant.vectorSize,
    });
    duringEmbed();
    embedded.push(...texts);
    return { vectors: texts };
  },
}));

import { DEFAULT_CONFIG } from "../../../../config/defaults.js";
import {
  invalidateConfigCache,
  loadRawConfig,
  saveRawConfig,
} from "../../../../config/loader.js";
import type { AssistantConfig } from "../../../../config/types.js";
import {
  deleteMemoryCheckpoint,
  resetMessageCursorCheckpoint,
} from "../../../../persistence/checkpoints.js";
import { getDb, getMemoryDb } from "../../../../persistence/db-connection.js";
import { initializeDb } from "../../../../persistence/db-init.js";
import {
  hasActiveJobOfType,
  type MemoryJob,
} from "../../../../persistence/jobs-store.js";
import { rawRun } from "../../../../persistence/raw-query.js";
import {
  embedMessageCatchUpJob,
  embedMessageJob,
  meaningPieces,
  searchMessagesByMeaning,
} from "../message-meaning.js";

await initializeDb();

const SOFA = "The sofa arrives on Friday, so the living room has to be empty.";
const LAMP = "The lamp goes back to the store, because the shade is cracked.";

function addConversation(
  id: string,
  { type = "standard", source = "user" } = {},
): void {
  rawRun(
    "test:insertConversation",
    `INSERT INTO conversations
       (id, created_at, updated_at, conversation_type, source)
     VALUES (?, 1, 1, ?, ?)`,
    id,
    type,
    source,
  );
}

function addMessage(
  id: string,
  content: string,
  { conversationId = "chat", createdAt = 1, finalized = 1 } = {},
): void {
  rawRun(
    "test:insertMessage",
    `INSERT INTO messages
       (id, conversation_id, role, content, created_at, finalized)
     VALUES (?, ?, 'user', ?, ?, ?)`,
    id,
    conversationId,
    content,
    createdAt,
    finalized,
  );
}

function embed(messageId: string): Promise<void> {
  return embedMessageJob(
    { payload: { messageId } } as unknown as MemoryJob,
    DEFAULT_CONFIG,
  );
}

beforeEach(() => {
  getDb().run("DELETE FROM messages");
  getDb().run("DELETE FROM conversations");
  getMemoryDb()!.run("DELETE FROM memory_jobs");
  for (const key of actualDenseIndex.MESSAGES_DENSE_CURSOR_KEYS) {
    deleteMemoryCheckpoint(key);
  }
  stored.clear();
  embedded = [];
  collectionExists = true;
  selectedModel = "Xenova/bge-small-en-v1.5";
  asked = [];
  duringEmbed = () => {};
  addConversation("chat");
});

const text = (value: string) => ({ type: "text", text: value });
const toolUse = { type: "tool_use", id: "t1", name: "bash", input: {} };

describe("what is embedded from a message", () => {
  test.each<[string, string, unknown[], Record<string, unknown>, string[]]>([
    ["what the user wrote", "user", [text(SOFA)], {}, [SOFA]],
    [
      "the final answer, not the notes before a tool call",
      "assistant",
      [text(LAMP), toolUse, text(SOFA)],
      {},
      [SOFA],
    ],
    [
      "not a turn that ends on a tool",
      "assistant",
      [text(SOFA), toolUse],
      {},
      [],
    ],
    [
      "not a tool result",
      "user",
      [{ type: "tool_result", tool_use_id: "t1", content: SOFA }],
      {},
      [],
    ],
    ["not an automated prompt", "user", [text(SOFA)], { automated: true }, []],
    ["not a hidden message", "user", [text(SOFA)], { hidden: true }, []],
    ["not a few words", "user", [text("ok do it")], {}, []],
  ])("%s", (_name, role, content, metadata, expected) => {
    expect(
      meaningPieces({
        role,
        content: JSON.stringify(content),
        metadata: JSON.stringify(metadata),
      }).map((piece) => piece.text),
    ).toEqual(expected);
  });

  test("every piece of outside content says where it came from", () => {
    const outside = `<external_content source="slack" origin="@alice">\n${`${SOFA} `.repeat(60)}\n</external_content>`;
    const pieces = meaningPieces({
      role: "user",
      content: JSON.stringify([text(LAMP), text(outside)]),
      metadata: null,
    });
    expect(pieces.length).toBeGreaterThan(2);
    expect(pieces.map((piece) => piece.external)).toEqual([
      undefined,
      ...pieces.slice(1).map(() => ({
        source: "slack" as const,
        sourceDetail: "@alice",
      })),
    ]);
  });
});

describe("keeping vectors in line with the message", () => {
  test("an edit while embedding wins", async () => {
    addMessage("m1", SOFA);
    duringEmbed = () => {
      duringEmbed = () => {};
      rawRun("test:edit", "UPDATE messages SET content = ?", LAMP);
    };
    await embed("m1");
    expect(stored.get("m1")).toEqual([LAMP]);
  });

  test("a message deleted while embedding leaves nothing behind", async () => {
    addMessage("m1", SOFA);
    duringEmbed = () => {
      rawRun("test:delete", "DELETE FROM messages");
    };
    await embed("m1");
    expect(embedded).toEqual([SOFA]);
    expect(stored.size).toBe(0);
  });

  test("message text stays on this machine, whatever main memory uses", async () => {
    addMessage("m1", SOFA);
    await embedMessageJob(
      { payload: { messageId: "m1" } } as unknown as MemoryJob,
      {
        ...DEFAULT_CONFIG,
        memory: {
          ...DEFAULT_CONFIG.memory,
          embeddings: { ...DEFAULT_CONFIG.memory.embeddings, provider: "auto" },
          qdrant: { ...DEFAULT_CONFIG.memory.qdrant, vectorSize: 1536 },
        },
      },
    );
    expect(embedded).toEqual([SOFA]);
    expect(asked).toEqual([{ provider: "local", vectorSize: 384 }]);
  });
});

describe("catching up on older messages", () => {
  test("continues after a failure, without embedding anything twice", async () => {
    for (let i = 0; i < 150; i++) {
      // Pairs share a timestamp, so the walk has to order by id as well.
      addMessage(`m${String(i).padStart(3, "0")}`, `${SOFA} Note ${i}.`, {
        createdAt: 1 + Math.floor(i / 2),
      });
    }
    duringEmbed = () => {
      if (embedded.length === 120) {
        duringEmbed = () => {};
        throw new Error("model stopped");
      }
    };

    await embedMessageCatchUpJob(DEFAULT_CONFIG);
    await expect(embedMessageCatchUpJob(DEFAULT_CONFIG)).rejects.toThrow(
      "model stopped",
    );
    await embedMessageCatchUpJob(DEFAULT_CONFIG);

    expect(stored.size).toBe(150);
    expect(embedded).toHaveLength(150);
  });

  test("a message saved while the collection is missing starts a new walk", async () => {
    addMessage("older", SOFA, { createdAt: 1 });
    addMessage("newer", LAMP, { createdAt: 2 });
    await embedMessageCatchUpJob(DEFAULT_CONFIG);
    stored.clear();
    collectionExists = false;

    await embed("newer");
    expect(hasActiveJobOfType("embed_message_catch_up")).toBe(true);
    await embedMessageCatchUpJob(DEFAULT_CONFIG);

    expect([...stored.keys()].sort()).toEqual(["newer", "older"]);
  });

  test("a walk that loses the collection starts over", async () => {
    addMessage("m1", SOFA, { createdAt: 1 });
    addMessage("m2", LAMP, { createdAt: 2 });
    duringEmbed = () => {
      if (embedded.length === 1) {
        duringEmbed = () => {};
        stored.clear();
        collectionExists = false;
      }
    };

    await embedMessageCatchUpJob(DEFAULT_CONFIG);
    expect(hasActiveJobOfType("embed_message_catch_up")).toBe(true);
    await embedMessageCatchUpJob(DEFAULT_CONFIG);

    expect([...stored.keys()].sort()).toEqual(["m1", "m2"]);
  });

  test("an edit made while another model is selected is picked up later", async () => {
    addMessage("edited", SOFA, { createdAt: 1 });
    addMessage("newer", SOFA, { createdAt: 2 });
    await embedMessageCatchUpJob(DEFAULT_CONFIG);

    selectedModel = "another-model";
    rawRun(
      "test:edit",
      "UPDATE messages SET content = ? WHERE id = 'edited'",
      LAMP,
    );
    await embed("edited");
    expect([...stored.keys()]).toEqual(["newer"]);

    selectedModel = "Xenova/bge-small-en-v1.5";
    await embedMessageCatchUpJob(DEFAULT_CONFIG);
    expect(stored.get("edited")).toEqual([LAMP]);
    expect(embedded).toEqual([SOFA, SOFA, LAMP]);
  });

  test("a walk that memory was turned off during is repeated", async () => {
    addMessage("m1", SOFA, { createdAt: 1 });
    const raw = loadRawConfig();
    try {
      duringEmbed = () => {
        saveRawConfig({ ...raw, memory: { enabled: false } });
        invalidateConfigCache();
      };
      await embedMessageCatchUpJob(DEFAULT_CONFIG);
    } finally {
      saveRawConfig(raw);
      invalidateConfigCache();
    }
    stored.clear();
    duringEmbed = () => {};
    await embedMessageCatchUpJob(DEFAULT_CONFIG);
    expect(stored.get("m1")).toEqual([SOFA]);
  });

  test("only finished messages in chats with the user", async () => {
    addConversation("imported", { source: "import:example" });
    addConversation("background", { type: "background" });
    addConversation("subagent", { source: "subagent" });
    addMessage("chat-1", SOFA);
    addMessage("imported-1", SOFA, { conversationId: "imported" });
    addMessage("background-1", SOFA, { conversationId: "background" });
    addMessage("subagent-1", SOFA, { conversationId: "subagent" });
    addMessage("unfinished", SOFA, { finalized: 0 });

    await embedMessageCatchUpJob(DEFAULT_CONFIG);

    expect([...stored.keys()].sort()).toEqual(["chat-1", "imported-1"]);
  });
});

test("nothing is embedded for a search while memory is off", async () => {
  const search = () =>
    searchMessagesByMeaning(DEFAULT_CONFIG, "couch delivery", "current");
  const raw = loadRawConfig();
  try {
    saveRawConfig({ ...raw, memory: { enabled: false } });
    invalidateConfigCache();
    expect(await search()).toEqual([]);
    expect(embedded).toEqual([]);
  } finally {
    saveRawConfig(raw);
    invalidateConfigCache();
  }
  expect(await search()).toHaveLength(1);
});
