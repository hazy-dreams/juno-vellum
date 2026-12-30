// Browser and computer-use sessions, read as a heading on each reply's own
// steps. Live vision and ambient sessions span the back and forth itself, so
// they wrap whole messages instead (`group-session-items.ts`).

import type {
  ModeSession,
  ModeSessionDescriptor,
} from "@vellumai/assistant-api";

import type { TranscriptItem } from "@/domains/chat/transcript/types";

import type { SessionGroupMode } from "./session-group-row";
import {
  MODE_PRESENTATION,
  sessionSpanSummary,
  type SessionGroupSummaryInput,
} from "./session-group-summary";
import { messageItemHasIdentity } from "./transcript-message-identity";

export function isStepSession({ mode }: ModeSession): boolean {
  return mode === "browser" || mode === "computer_use";
}

/** What a reply's steps heading says about the session the reply worked in. */
export interface StepSession {
  mode: SessionGroupMode;
  summary: SessionGroupSummaryInput;
  /** Deterministic story/test override for the running time. */
  clockNow?: number;
}

export type StepSessionsByKey = Readonly<Record<string, StepSession>>;

/**
 * The step session of every reply that worked in one, by transcript item key.
 *
 * A session can cover several replies. Each gets its own heading and time, and
 * only the newest one with steps carries the session's live or final state.
 */
export function resolveStepSessions(
  items: readonly TranscriptItem[],
  {
    descriptorsById,
    connected,
    clockNow,
  }: {
    descriptorsById: ReadonlyMap<string, ModeSessionDescriptor>;
    connected: boolean;
    clockNow?: number;
  },
): StepSessionsByKey {
  const sessionsByKey: Record<string, StepSession> = {};
  const seenSessionIds = new Set<string>();
  for (const item of items.toReversed()) {
    if (item.kind !== "message" || item.message.role !== "assistant") {
      continue;
    }
    const { modeSession, modeSessionActivity, timestamp, toolCalls } =
      item.message;
    if (!modeSession || !isStepSession(modeSession) || !toolCalls?.length) {
      continue;
    }
    const descriptor = descriptorsById.get(modeSession.id);
    if (!descriptor) {
      continue;
    }
    sessionsByKey[item.key] = {
      mode: MODE_PRESENTATION[modeSession.mode],
      clockNow,
      summary: sessionSpanSummary(
        {
          containsFirstBoundary: messageItemHasIdentity(
            item,
            descriptor.summary.firstIncludedMessageId,
          ),
          containsLastBoundary: !seenSessionIds.has(modeSession.id),
          firstActivityAt: modeSessionActivity?.firstAt ?? timestamp ?? null,
          lastActivityAt: modeSessionActivity?.lastAt ?? timestamp ?? null,
        },
        descriptor,
        connected,
      ),
    };
    seenSessionIds.add(modeSession.id);
  }
  return sessionsByKey;
}
