import { beforeEach, describe, expect, mock, test } from "bun:test";

let points: Array<{ score: number; payload: Record<string, unknown> }> = [];
let collectionExists = true;
let cursorWhenCreated: unknown;

mock.module("@qdrant/js-client-rest", () => ({
  QdrantClient: class {
    async query(_name: string, { limit }: { limit: number }) {
      return { points: points.slice(0, limit) };
    }
    async collectionExists() {
      return { exists: collectionExists };
    }
    async createCollection() {
      collectionExists = true;
      cursorWhenCreated = readMessageCursorCheckpoint(
        ...MESSAGES_DENSE_CURSOR_KEYS,
      );
    }
    async createPayloadIndex() {}
    async upsert() {
      if (!collectionExists) {
        throw Object.assign(new Error("Not Found"), { status: 404 });
      }
    }
    async delete() {}
  },
}));

import {
  readMessageCursorCheckpoint,
  writeMessageCursorCheckpoint,
} from "../../checkpoints.js";
import { initializeDb } from "../../db-init.js";
import {
  MESSAGES_DENSE_CURSOR_KEYS,
  MESSAGES_DENSE_MODEL,
  MessagesDenseIndex,
} from "../messages-dense-index.js";

await initializeDb();

const index = new MessagesDenseIndex("http://qdrant.invalid", false);
const { minScore, minLead, backgroundRank } = MESSAGES_DENSE_MODEL;

function point(messageId: string, score: number, piece = 0) {
  return { score, payload: { message_id: messageId, piece } };
}

/** Enough equally close pieces to fill the background. */
function crowd(score: number) {
  return Array.from({ length: backgroundRank }, (_, i) =>
    point(`crowd-${i}`, score),
  );
}

async function matches(): Promise<string[]> {
  const hits = await index.search([], "current");
  return hits.map((hit) => `${hit.messageId}#${hit.piece}`);
}

beforeEach(() => {
  points = [];
  collectionExists = true;
});

describe("what counts as a match", () => {
  test("nothing under the minimum score", async () => {
    points = [point("near", minScore + 0.01), point("far", minScore - 0.01)];
    expect(await matches()).toEqual(["near#0"]);
  });

  test("nothing when every piece is about as close", async () => {
    points = crowd(minScore + 0.1);
    expect(await matches()).toEqual([]);
  });

  test("only what stands out from the crowd", async () => {
    const background = minScore + 0.05;
    points = [
      point("clear", background + minLead + 0.01),
      point("almost", background + minLead - 0.01),
      ...crowd(background),
    ];
    expect(await matches()).toEqual(["clear#0"]);
  });

  test("nothing from a point it can't read", async () => {
    points = [
      { score: minScore + 0.1, payload: { message_id: "no-piece" } },
      point("good", minScore + 0.05),
    ];
    expect(await matches()).toEqual(["good#0"]);
  });

  test("a message once, at its closest piece", async () => {
    points = [
      point("long", minScore + 0.1, 3),
      point("long", minScore + 0.05, 1),
    ];
    expect(await matches()).toEqual(["long#3"]);
  });
});

test("only the catch-up walk creates the collection, from the beginning", async () => {
  writeMessageCursorCheckpoint(...MESSAGES_DENSE_CURSOR_KEYS, {
    createdAt: 5,
    messageId: "m5",
  });
  collectionExists = false;

  expect(await index.replaceMessage("m6", "c1", [[1, 0]])).toBe(false);
  expect(collectionExists).toBe(false);

  await index.ensureCollection();
  expect(cursorWhenCreated).toEqual({ createdAt: 0, messageId: "" });
  expect(await index.replaceMessage("m6", "c1", [[1, 0]])).toBe(true);
});
