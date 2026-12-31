import { beforeEach, describe, expect, mock, test } from "bun:test";

/** What the index holds, by point id. */
const stored = new Map<string, { messageId: string; text: string }>();
let ranked: Array<{ messageId: string; text: string; score: number }> = [];
let embedded: string[] = [];
let selected = { provider: "local", model: "Xenova/bge-small-en-v1.5" };
let modelWorks = true;

const actualDenseIndex =
  await import("../../../../persistence/embeddings/messages-dense-index.js");
const { messagePiecePointId } = actualDenseIndex;
mock.module(
  "../../../../persistence/embeddings/messages-dense-index.js",
  () => ({
    ...actualDenseIndex,
    getMessagesDenseIndex: () => ({
      storedPointIds: async (only?: string) => {
        const ids = new Map<string, Set<string>>();
        for (const [id, { messageId }] of stored) {
          if (only === undefined || only === messageId) {
            ids.set(messageId, (ids.get(messageId) ?? new Set()).add(id));
          }
        }
        return ids;
      },
      upsertPoints: async (
        message: { id: string },
        points: Array<{ id: string; vector: string }>,
      ) => {
        for (const { id, vector } of points) {
          stored.set(id, { messageId: message.id, text: vector });
        }
      },
      deletePoints: async (ids: string[]) => {
        for (const id of ids) {
          stored.delete(id);
        }
      },
      search: async () =>
        ranked.map(({ messageId, text, score }) => ({
          messageId,
          pointId: messagePiecePointId(messageId, text),
          score,
        })),
    }),
  }),
);

const actualBackend =
  await import("../../../../persistence/embeddings/embedding-backend.js");
mock.module("../../../../persistence/embeddings/embedding-backend.js", () => ({
  ...actualBackend,
  selectEmbeddingBackend: async () => ({
    backend: {
      ...selected,
      // Each "vector" is the text itself, so the tests can see what is stored.
      embed: async (texts: string[]) => {
        if (!modelWorks) {
          throw new Error("model stopped");
        }
        embedded.push(...texts);
        return texts;
      },
    },
  }),
  embedWithBackend: async () => {
    throw new Error("the shared path can send text to a cloud model");
  },
}));

import { DEFAULT_CONFIG } from "../../../../config/defaults.js";
import {
  invalidateConfigCache,
  loadRawConfig,
  saveRawConfig,
} from "../../../../config/loader.js";
import { getDb, getMemoryDb } from "../../../../persistence/db-connection.js";
import { initializeDb } from "../../../../persistence/db-init.js";
import type { MemoryJob } from "../../../../persistence/jobs-store.js";
import { rawRun } from "../../../../persistence/raw-query.js";
import { memoryJobs } from "../../../../persistence/schema/index.js";
import {
  embedMessageJob,
  meaningPieces,
  reconcileMessageEmbeddingsJob,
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

function edit(id: string, content: string): void {
  rawRun(
    "test:edit",
    "UPDATE messages SET content = ? WHERE id = ?",
    content,
    id,
  );
}

function embed(messageId: string): Promise<void> {
  return embedMessageJob(
    { payload: { messageId } } as unknown as MemoryJob,
    DEFAULT_CONFIG,
  );
}

function storedTexts(messageId: string): string[] {
  return [...stored.values()]
    .filter((point) => point.messageId === messageId)
    .map((point) => point.text);
}

/** Compare everything, and return the messages that were queued. */
async function reconcile(): Promise<string[]> {
  getMemoryDb()!.delete(memoryJobs).run();
  await reconcileMessageEmbeddingsJob(DEFAULT_CONFIG);
  return queuedJobs().map((job) => JSON.parse(job.payload).messageId);
}

function queuedJobs() {
  return getMemoryDb()!
    .select()
    .from(memoryJobs)
    .all()
    .sort((a, b) => a.runAfter - b.runAfter);
}

beforeEach(() => {
  getDb().run("DELETE FROM messages");
  getDb().run("DELETE FROM conversations");
  getMemoryDb()!.delete(memoryJobs).run();
  stored.clear();
  ranked = [];
  embedded = [];
  selected = { provider: "local", model: "Xenova/bge-small-en-v1.5" };
  modelWorks = true;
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

describe("embedding one message", () => {
  const filler = `${LAMP} `.repeat(40);

  test("an edit only embeds the part that changed", async () => {
    addMessage("m1", `${filler}\n\n${SOFA}`);
    await embed("m1");
    const before = storedTexts("m1");
    expect(before.length).toBeGreaterThan(1);

    embedded = [];
    edit("m1", `${filler}\n\n${SOFA} The door is wide enough.`);
    await embed("m1");

    expect(embedded.length).toBeLessThan(before.length);
    expect(storedTexts("m1").sort()).toEqual(
      meaningPieces({
        role: "user",
        content: `${filler}\n\n${SOFA} The door is wide enough.`,
        metadata: null,
      })
        .map((piece) => piece.text)
        .sort(),
    );
  });

  test("a deleted message leaves nothing behind", async () => {
    addMessage("m1", SOFA);
    addMessage("m2", SOFA);
    await embed("m1");
    await embed("m2");
    rawRun("test:delete", "DELETE FROM messages WHERE id = 'm1'");
    await embed("m1");
    expect(storedTexts("m1")).toEqual([]);
    expect(storedTexts("m2")).toEqual([SOFA]);
  });
});

describe("comparing the index with the messages", () => {
  test("queues every message that differs, and nothing else", async () => {
    for (const id of ["same", "edited", "deleted", "lost", "half"]) {
      addMessage(id, `${SOFA} ${id}`);
      await embed(id);
    }
    edit("edited", LAMP);
    rawRun("test:delete", "DELETE FROM messages WHERE id = 'deleted'");
    stored.delete(messagePiecePointId("lost", `${SOFA} lost`));
    stored.set("extra-point", { messageId: "half", text: LAMP });
    addMessage("never-embedded", SOFA);
    addMessage("too-short", "ok do it");

    const differing = ["deleted", "edited", "half", "lost", "never-embedded"];
    expect((await reconcile()).sort()).toEqual(differing);

    for (const id of differing) {
      await embed(id);
    }
    expect(await reconcile()).toEqual([]);
  });

  test("covers every message, and spaces out the work", async () => {
    for (let i = 0; i < 1100; i++) {
      // Pairs share a timestamp, so the walk has to order by id as well.
      addMessage(`m${String(i).padStart(4, "0")}`, SOFA, {
        createdAt: 1 + Math.floor(i / 2),
      });
    }
    expect(new Set(await reconcile()).size).toBe(1100);
    const jobs = queuedJobs();
    expect(jobs).toHaveLength(1100);
    expect(jobs.at(-1)!.runAfter - jobs[0].runAfter).toBeGreaterThan(60_000);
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

    expect((await reconcile()).sort()).toEqual(["chat-1", "imported-1"]);
  });

  test("queues nothing for a model that can't run", async () => {
    addMessage("m1", SOFA);
    modelWorks = false;
    await expect(reconcile()).rejects.toThrow("model stopped");
    expect(queuedJobs()).toEqual([]);
  });
});

test.each([
  { provider: "local", model: "another-model" },
  { provider: "openai", model: "Xenova/bge-small-en-v1.5" },
])("no text goes to $provider $model", async (other) => {
  addMessage("m1", SOFA);
  await embed("m1");
  edit("m1", LAMP);
  embedded = [];
  ranked = [{ messageId: "m1", text: LAMP, score: 0.8 }];

  selected = other;
  await embed("m1");
  expect(await reconcile()).toEqual([]);
  expect(await searchMessagesByMeaning(DEFAULT_CONFIG, "lamp", "now")).toEqual(
    [],
  );
  expect(embedded).toEqual([]);

  selected = { provider: "local", model: "Xenova/bge-small-en-v1.5" };
  expect(await reconcile()).toEqual(["m1"]);
});

describe("searching", () => {
  const search = () =>
    searchMessagesByMeaning(DEFAULT_CONFIG, "couch delivery", "current");

  test("ignores text a message no longer has", async () => {
    addMessage("edited", SOFA);
    ranked = [
      { messageId: "edited", text: LAMP, score: 0.9 },
      { messageId: "deleted", text: LAMP, score: 0.85 },
      { messageId: "edited", text: SOFA, score: 0.8 },
    ];
    expect(await search()).toEqual([
      { messageId: "edited", score: 0.8, piece: { text: SOFA } },
    ]);
  });

  test("returns a message once, at its closest part", async () => {
    const content = `${`${LAMP} `.repeat(40)}\n\n${SOFA}`;
    addMessage("long", content);
    const pieces = meaningPieces({ role: "user", content, metadata: null });
    const [first, last] = [pieces[0].text, pieces.at(-1)!.text];
    ranked = [
      { messageId: "long", text: last, score: 0.9 },
      { messageId: "long", text: first, score: 0.8 },
    ];
    expect(await search()).toEqual([
      { messageId: "long", score: 0.9, piece: { text: last } },
    ]);
  });

  test("embeds nothing while memory is off", async () => {
    const raw = loadRawConfig();
    try {
      saveRawConfig({ ...raw, memory: { enabled: false } });
      invalidateConfigCache();
      await search();
      expect(embedded).toEqual([]);
    } finally {
      saveRawConfig(raw);
      invalidateConfigCache();
    }
    await search();
    expect(embedded).toEqual(["couch delivery"]);
  });
});
