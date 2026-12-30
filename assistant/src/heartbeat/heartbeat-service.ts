/**
 * Heartbeats: once the main conversation has been quiet for a while, the
 * assistant wakes in it, with its full history, and follows HEARTBEAT.md. It
 * speaks up in one message or leaves no trace.
 *
 * Each message from the user gets one heartbeat. If the user then stays away,
 * there is one a day for a week, and none after that. When the next one is due
 * is worked out from the conversation and past runs, so a restart changes
 * nothing.
 */
import { getConfig } from "../config/loader.js";
import { getGuardianDelivery } from "../contacts/guardian-delivery-reader.js";
import { findConversation } from "../daemon/conversation-registry.js";
import {
  formatTurnTimestamp,
  resolveTurnTimezoneContext,
} from "../daemon/date-context.js";
import {
  checkDiskPressureBackgroundGate,
  diskPressureBackgroundSkipLogFields,
  shouldLogDiskPressureBackgroundSkip,
} from "../daemon/disk-pressure-background-gate.js";
import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../daemon/trust-context.js";
import {
  getConversation,
  getLastMessageFromUser,
} from "../persistence/conversation-crud.js";
import { getBindingByChannelChat } from "../persistence/external-conversation-store.js";
import { isLifecycleQuiesced } from "../persistence/lifecycle-quiesce.js";
import {
  hasPendingAgentWake,
  wakeAgentForOpportunity,
} from "../runtime/agent-wake.js";
import { computeNextRunAt } from "../schedule/recurrence-engine.js";
import { readTextFileSync } from "../util/fs.js";
import { getLogger } from "../util/logger.js";
import { getWorkspacePromptPath } from "../util/platform.js";
import { stripCommentLines } from "../util/strip-comment-lines.js";
import {
  closeInterruptedHeartbeatRuns,
  finishHeartbeatRun,
  getLastHeartbeatRunAt,
  hadHeartbeatFor,
  HEARTBEAT_TIME_LIMIT_MS,
  startHeartbeatRun,
} from "./heartbeat-run-store.js";

const log = getLogger("heartbeat");

const MAIN_CHANNEL = "imessage";
const CHECK_INTERVAL_MS = 30_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** Daily heartbeats run from 9:30 AM to 4:30 PM in the user's time zone. */
const MIDNIGHT = "0 0 * * *";
const DAYTIME_START = "30 9 * * *";
const DAYTIME_MS = 7 * HOUR_MS;
/** How long before daytime ends a daily heartbeat is due at the latest. */
const DAYTIME_MARGIN_MS = HOUR_MS / 2;
/** Daily heartbeats stop this long after the user's last message. */
const DAILY_LIMIT_MS = 7 * DAY_MS;

const REPLY_RULE =
  "Only your last message here is sent. To say nothing, reply with only <no_response/>.";

interface NextHeartbeat {
  conversationId: string;
  /** The user's message it is for, or null for a daily one. */
  userMessageId: string | null;
  dueAt: number;
}

let timer: ReturnType<typeof setInterval> | null = null;
let checking = false;

function readInstructions(): string {
  return stripCommentLines(
    readTextFileSync(getWorkspacePromptPath("HEARTBEAT.md")) ?? "",
  ).trim();
}

/** The conversation the user's own iMessage chat is in, if they have one. */
async function findMainConversationId(): Promise<string | null> {
  const guardians = await getGuardianDelivery({ channelTypes: [MAIN_CHANNEL] });
  const chatId = guardians?.find(
    (guardian) => guardian.externalChatId,
  )?.externalChatId;
  return chatId
    ? (getBindingByChannelChat(MAIN_CHANNEL, chatId)?.conversationId ?? null)
    : null;
}

/**
 * When the daily heartbeat after `lastRunAt` is due: 24 hours later, kept within
 * daytime on the next day. Daytime that is already over at `now` doesn't count.
 */
function dailyHeartbeatDueAt(lastRunAt: number, now: number): number {
  const { userTimezone, detectedTimezone } = getConfig().ui;
  const timezone = resolveTurnTimezoneContext({
    configuredUserTimeZone: userTimezone,
    detectedTimezone,
  }).effectiveTimezone;
  const next = (expression: string, after: number) =>
    computeNextRunAt({ syntax: "cron", expression, timezone }, after);

  const nextDay = next(MIDNIGHT, lastRunAt);
  const start = next(DAYTIME_START, Math.max(nextDay, now - DAYTIME_MS));
  const latest = start + DAYTIME_MS - DAYTIME_MARGIN_MS;
  return Math.max(start, Math.min(lastRunAt + DAY_MS, latest));
}

async function findNextHeartbeat(now: number): Promise<NextHeartbeat | null> {
  const { enabled, quietMinutes } = getConfig().heartbeat;
  if (!enabled || !readInstructions()) {
    return null;
  }
  const conversationId = await findMainConversationId();
  if (!conversationId) {
    return null;
  }
  const lastMessageAt = getConversation(conversationId)?.lastMessageAt;
  const userMessage = getLastMessageFromUser(conversationId);
  if (!lastMessageAt || !userMessage) {
    return null;
  }
  const quietAt = lastMessageAt + quietMinutes * 60_000;
  if (!hadHeartbeatFor(userMessage.id)) {
    return { conversationId, userMessageId: userMessage.id, dueAt: quietAt };
  }
  const lastRunAt = getLastHeartbeatRunAt();
  const dailyUntil = userMessage.createdAt + DAILY_LIMIT_MS;
  if (!lastRunAt || now > dailyUntil) {
    return null;
  }
  const dueAt = Math.max(quietAt, dailyHeartbeatDueAt(lastRunAt, now));
  return dueAt <= dailyUntil
    ? { conversationId, userMessageId: null, dueAt }
    : null;
}

/** When the next heartbeat is due if nobody says anything, or null if none is. */
export async function getNextHeartbeatAt(): Promise<number | null> {
  return (await findNextHeartbeat(Date.now()))?.dueAt ?? null;
}

async function runHeartbeat(
  conversationId: string,
  userMessageId: string | null,
): Promise<boolean> {
  const runId = startHeartbeatRun({ conversationId, userMessageId });
  if (!runId) {
    return false;
  }
  const timeLimit = AbortSignal.timeout(HEARTBEAT_TIME_LIMIT_MS);
  const { userTimezone, detectedTimezone } = getConfig().ui;
  const now = formatTurnTimestamp({
    configuredUserTimeZone: userTimezone,
    detectedTimezone,
  });
  try {
    const result = await wakeAgentForOpportunity({
      conversationId,
      source: "heartbeat",
      hint: `${readInstructions()}\n\nIt is ${now}. ${REPLY_RULE}`,
      hintRole: "user",
      suppressWakeSurface: true,
      discardUnlessReply: true,
      clientless: true,
      trustContext: INTERNAL_GUARDIAN_TRUST_CONTEXT,
      signal: timeLimit,
    });
    if (result.invoked) {
      finishHeartbeatRun(runId, { status: "ok" });
    } else {
      finishHeartbeatRun(runId, {
        status: timeLimit.aborted ? "timeout" : "error",
        error: result.reason,
      });
    }
    log.info({ conversationId, runId, ...result }, "Heartbeat finished");
    return result.invoked;
  } catch (err) {
    finishHeartbeatRun(runId, {
      status: "error",
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/** Runs the heartbeat that is due, if there is one. */
export async function runDueHeartbeat(now = Date.now()): Promise<boolean> {
  const next = await findNextHeartbeat(now);
  if (
    !next ||
    next.dueAt > now ||
    isLifecycleQuiesced() ||
    hasPendingAgentWake(next.conversationId) ||
    findConversation(next.conversationId)?.hasInFlightWork()
  ) {
    return false;
  }
  const diskPressure = checkDiskPressureBackgroundGate();
  if (diskPressure.action === "skip") {
    if (shouldLogDiskPressureBackgroundSkip("heartbeat")) {
      log.warn(
        diskPressureBackgroundSkipLogFields(diskPressure),
        "Heartbeat waits for disk space",
      );
    }
    return false;
  }
  return runHeartbeat(next.conversationId, next.userMessageId);
}

/**
 * Runs a heartbeat right away, outside the ones that come due. Returns
 * whether it ran: it needs a main conversation and something in HEARTBEAT.md.
 */
export async function runHeartbeatNow(): Promise<boolean> {
  const conversationId = await findMainConversationId();
  if (!conversationId || !readInstructions()) {
    return false;
  }
  return runHeartbeat(conversationId, null);
}

export function startHeartbeatService(): void {
  if (timer) {
    return;
  }
  try {
    closeInterruptedHeartbeatRuns();
  } catch (err) {
    log.error({ err }, "Could not close interrupted heartbeat runs");
  }
  timer = setInterval(() => {
    if (checking) {
      return;
    }
    checking = true;
    void runDueHeartbeat()
      .catch((err) => log.error({ err }, "Heartbeat failed"))
      .finally(() => {
        checking = false;
      });
  }, CHECK_INTERVAL_MS);
}

export function stopHeartbeatService(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
