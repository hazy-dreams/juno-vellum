import { beforeEach, describe, expect, mock, test } from "bun:test";

interface StoredPoint {
  id: string;
  payload: Record<string, unknown>;
}

let ranked: Array<StoredPoint & { score: number }> = [];
/** The points in the collection, or null while it does not exist. */
let collection: StoredPoint[] | null = [];

function existing(): StoredPoint[] {
  if (!collection) {
    throw Object.assign(new Error("Not Found"), { status: 404 });
  }
  return collection;
}

mock.module("@qdrant/js-client-rest", () => ({
  QdrantClient: class {
    async query(_name: string, { limit }: { limit: number }) {
      existing();
      return { points: ranked.slice(0, limit) };
    }
    async scroll(
      _name: string,
      { limit, offset }: { limit: number; offset?: string },
    ) {
      const points = existing();
      const start = points.findIndex(({ id }) => id === offset);
      const from = Math.max(start, 0);
      return {
        points: points.slice(from, from + limit),
        next_page_offset: points[from + limit]?.id ?? null,
      };
    }
    async createCollection() {
      collection = [];
    }
    async createPayloadIndex() {}
    async upsert(_name: string, { points }: { points: StoredPoint[] }) {
      existing().push(...points);
    }
    async delete() {
      existing();
    }
  },
}));

import {
  MESSAGES_DENSE_MODEL,
  MessagesDenseIndex,
} from "../messages-dense-index.js";

const index = new MessagesDenseIndex("http://qdrant.invalid", false);
const { minScore, minLead, backgroundRank } = MESSAGES_DENSE_MODEL;

function point(messageId: string, score: number) {
  return {
    id: `${messageId}-point`,
    score,
    payload: { message_id: messageId },
  };
}

/** Enough equally close pieces to fill the background. */
function crowd(score: number) {
  return Array.from({ length: backgroundRank }, (_, i) =>
    point(`crowd-${i}`, score),
  );
}

async function matches(): Promise<string[]> {
  return (await index.search([], "current")).map((hit) => hit.messageId);
}

beforeEach(() => {
  ranked = [];
  collection = [];
});

describe("what counts as a match", () => {
  test("nothing under the minimum score", async () => {
    ranked = [point("near", minScore + 0.01), point("far", minScore - 0.01)];
    expect(await matches()).toEqual(["near"]);
  });

  test("nothing when every piece is about as close", async () => {
    ranked = crowd(minScore + 0.1);
    expect(await matches()).toEqual([]);
  });

  test("only what stands out from the crowd", async () => {
    const background = minScore + 0.05;
    ranked = [
      point("clear", background + minLead + 0.01),
      point("almost", background + minLead - 0.01),
      ...crowd(background),
    ];
    expect(await matches()).toEqual(["clear"]);
  });

  test("nothing from a point it can't read", async () => {
    ranked = [
      { id: "damaged", score: minScore + 0.1, payload: {} },
      point("good", minScore + 0.05),
    ];
    expect(await matches()).toEqual(["good"]);
  });
});

test("every stored point is read, past the first page", async () => {
  collection = Array.from({ length: 2500 }, (_, i) => ({
    id: `p${i}`,
    payload: { message_id: `m${i % 1250}` },
  }));
  const stored = await index.storedPointIds();
  expect(stored.size).toBe(1250);
  expect([...stored.get("m1249")!]).toEqual(["p1249", "p2499"]);
});

test("a missing collection reads as empty until the first write creates it", async () => {
  collection = null;
  expect(await index.storedPointIds()).toEqual(new Map());
  expect(await matches()).toEqual([]);
  await index.deletePoints(["p1"]);
  await index.deleteByConversation("c1");
  expect(collection).toBeNull();

  await index.upsertPoints({ id: "m1", conversationId: "c1" }, [
    { id: "p1", vector: [1, 0] },
  ]);
  expect(await index.storedPointIds()).toEqual(
    new Map([["m1", new Set(["p1"])]]),
  );
});
