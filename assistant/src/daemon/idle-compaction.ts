/**
 * Compacts the main conversation once it is quiet and has filled its context
 * window past `compaction.idle.threshold`, so the next message doesn't stall on
 * compaction mid-chat. Claude can reread a conversation from its cache for an
 * hour after the last reply, so the wait is short enough to compact before that
 * runs out.
 */
import { getConfig } from "../config/loader.js";
import { getConversation } from "../persistence/conversation-crud.js";
import { getMainConversationId } from "../persistence/main-conversation-store.js";
import { getLogger } from "../util/logger.js";
import { getConversationIfExists } from "./conversation-store.js";
import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "./trust-context.js";

const log = getLogger("idle-compaction");

export const CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const QUIET_MS = 50 * 60 * 1000;

/** The last message the conversation was settled at, so it is settled once per threshold. */
let settledAt: number | null = null;
let settledThreshold: number | null = null;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

/** Returns whether it compacted the main conversation. */
export async function runIdleCompaction(now = Date.now()): Promise<boolean> {
  const { enabled, threshold } = getConfig().compaction.idle;
  const conversationId = enabled ? getMainConversationId() : null;
  const row = conversationId ? getConversation(conversationId) : null;
  if (!row) {
    return false;
  }
  if (threshold !== settledThreshold) {
    settledAt = null;
    settledThreshold = threshold;
  }
  const lastMessageAt = row.lastMessageAt ?? row.updatedAt;
  if (
    now - lastMessageAt < QUIET_MS ||
    settledAt === lastMessageAt ||
    (row.contextCompactedAt != null && row.contextCompactedAt >= lastMessageAt)
  ) {
    return false;
  }
  const conversation = await getConversationIfExists(row.id, {
    trustContext: INTERNAL_GUARDIAN_TRUST_CONTEXT,
  });
  if (!conversation || conversation.hasInFlightWork()) {
    return false;
  }
  const owner = await conversation.acquireProcessingFenced();
  if (owner === null) {
    return false;
  }
  try {
    await conversation.ensureActorScopedHistory();
    settledAt = lastMessageAt;
    if (conversation.contextFill() < threshold) {
      return false;
    }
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
    return result.compacted;
  } finally {
    conversation.emitActivityState("idle", "message_complete");
    conversation.releaseProcessing(owner);
    void conversation.kickDrainQueue("loop_complete", "idle_compaction");
  }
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
