/**
 * Compacts a quiet long-lived conversation that has filled its context window
 * past `compaction.idle.threshold`, so the next message doesn't stall on
 * compaction mid-chat. Claude can reread a conversation from its cache for an
 * hour after the last reply, so the wait is short enough to compact before that
 * runs out.
 */
import { getConfig } from "../config/loader.js";
import { listConversations } from "../persistence/conversation-queries.js";
import { getLogger } from "../util/logger.js";
import { getConversationIfExists } from "./conversation-store.js";

const log = getLogger("idle-compaction");

export const CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const QUIET_MS = 50 * 60 * 1000;

/** The conversations that are never finished, so another message will come. */
const listLongLivedConversations = () =>
  listConversations({ originChannel: "imessage" });

/** The last message each conversation was settled at, so it is settled once per threshold. */
const settledAt = new Map<string, number>();
let settledThreshold: number | null = null;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export async function runIdleCompaction(now = Date.now()): Promise<string[]> {
  const compacted: string[] = [];
  const { enabled, threshold } = getConfig().compaction.idle;
  if (!enabled) {
    return compacted;
  }
  if (threshold !== settledThreshold) {
    settledAt.clear();
    settledThreshold = threshold;
  }
  for (const row of listLongLivedConversations()) {
    const lastMessageAt = row.lastMessageAt ?? row.updatedAt;
    if (now - lastMessageAt < QUIET_MS) {
      continue;
    }
    if (
      settledAt.get(row.id) === lastMessageAt ||
      (row.contextCompactedAt != null &&
        row.contextCompactedAt >= lastMessageAt)
    ) {
      continue;
    }
    const conversation = await getConversationIfExists(row.id);
    if (!conversation || conversation.hasInFlightWork()) {
      continue;
    }
    if (conversation.contextFill() < threshold) {
      settledAt.set(row.id, lastMessageAt);
      continue;
    }
    const owner = await conversation.acquireProcessingFenced();
    if (owner === null) {
      continue;
    }
    settledAt.set(row.id, lastMessageAt);
    try {
      conversation.emitActivityState("thinking", "context_compacting");
      const result = await conversation.forceCompact();
      log.info(
        {
          conversationId: row.id,
          compacted: result.compacted,
          before: result.previousEstimatedInputTokens,
          after: result.estimatedInputTokens,
        },
        "Idle compaction ran",
      );
      if (result.compacted) {
        compacted.push(row.id);
      }
    } finally {
      conversation.emitActivityState("idle", "message_complete");
      conversation.releaseProcessing(owner);
      void conversation.kickDrainQueue("loop_complete", "idle_compaction");
    }
  }
  return compacted;
}

export function startIdleCompaction(): void {
  if (timer) {
    return;
  }
  timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void runIdleCompaction()
      .catch((err) => log.error({ err }, "Idle compaction failed"))
      .finally(() => {
        running = false;
      });
  }, CHECK_INTERVAL_MS);
}

export function stopIdleCompaction(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
