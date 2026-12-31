import { beforeEach, expect, test } from "bun:test";

import { DEFAULT_CONFIG } from "../../../../config/defaults.js";
import { deleteMemoryCheckpoint } from "../../../../persistence/checkpoints.js";
import { getMemoryDb } from "../../../../persistence/db-connection.js";
import { initializeDb } from "../../../../persistence/db-init.js";
import {
  _resetEmbeddingBillingBreaker,
  recordBillingBlock,
} from "../../../../persistence/embeddings/embedding-billing-breaker.js";
import {
  claimMemoryJobs,
  enqueueMemoryJob,
} from "../../../../persistence/jobs-store.js";
import { memoryJobs } from "../../../../persistence/schema/index.js";
import {
  maybeEnqueueMessageReconcileJob,
  MESSAGE_RECONCILE_CHECKPOINT,
} from "../jobs-worker.js";

await initializeDb();

const HOUR = 60 * 60 * 1000;
const NOW = 1_000 * HOUR;

/** Run the scheduler at `nowMs` and return the job types left in the queue. */
function queuedAt(nowMs: number, config = DEFAULT_CONFIG): string[] {
  maybeEnqueueMessageReconcileJob(config, nowMs);
  return getMemoryDb()!
    .select()
    .from(memoryJobs)
    .all()
    .map((job) => job.type);
}

beforeEach(() => {
  getMemoryDb()!.delete(memoryJobs).run();
  deleteMemoryCheckpoint(MESSAGE_RECONCILE_CHECKPOINT);
  _resetEmbeddingBillingBreaker();
});

test("messages are compared right away, then every hour", () => {
  expect(queuedAt(NOW)).toEqual(["reconcile_message_embeddings"]);
  getMemoryDb()!.delete(memoryJobs).run();
  expect(queuedAt(NOW + HOUR - 1)).toEqual([]);
  expect(queuedAt(NOW + HOUR)).toEqual(["reconcile_message_embeddings"]);
  expect(queuedAt(NOW + 2 * HOUR)).toHaveLength(1);
});

test("a comparison waits for messages that are still being embedded", () => {
  enqueueMemoryJob("embed_message", { messageId: "m1" });
  expect(queuedAt(NOW)).toEqual(["embed_message"]);
  getMemoryDb()!.delete(memoryJobs).run();
  expect(queuedAt(NOW + 1)).toEqual(["reconcile_message_embeddings"]);
});

test("nothing is compared while memory is off", () => {
  const off = {
    ...DEFAULT_CONFIG,
    memory: { ...DEFAULT_CONFIG.memory, enabled: false },
  };
  expect(queuedAt(NOW, off)).toEqual([]);
});

test("a cloud provider that refuses to bill doesn't hold up the local model", () => {
  recordBillingBlock();
  enqueueMemoryJob("embed_segment", { segmentId: "s1" });
  enqueueMemoryJob("embed_message", { messageId: "m1" });
  const claimed = claimMemoryJobs({ slowLlm: 2, fast: 2, embed: 2 });
  expect(claimed.map((job) => job.type)).toEqual(["embed_message"]);
});
