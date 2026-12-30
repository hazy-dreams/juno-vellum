import type {
  ModeSession,
  ModeSessionDescriptor,
} from "@vellumai/assistant-api";

import type { SessionGroupMode } from "./session-group-row";

export const MODE_PRESENTATION: Record<ModeSession["mode"], SessionGroupMode> =
  {
    computer_use: "computerUse",
    browser: "browser",
    live_vision: "liveVision",
    ambient: "ambient",
  };

export type SessionGroupPresentationState =
  | "working"
  | "waiting"
  | "finishing"
  | "completed"
  | "interrupted"
  | "disconnected"
  | "unavailable"
  | "settledSegment";

export interface SessionGroupSummaryInput {
  state: SessionGroupPresentationState;
  startedAt?: number | null;
  lastActivityAt?: number | null;
  endedAt?: number | null;
  now?: number | null;
}

export interface SessionGroupSummaryDescriptor {
  state: SessionGroupPresentationState;
  durationSeconds: number | null;
  lastActivityAt: number | null;
  endedAt: number | null;
}

export function isActiveSessionGroupState(
  state: SessionGroupPresentationState,
): state is "working" | "waiting" | "finishing" {
  return state === "working" || state === "waiting" || state === "finishing";
}

export function shouldPulseSessionGroupState(
  state: SessionGroupPresentationState,
): boolean {
  return state === "working";
}

export function normalizeSessionTimestamp(
  value: number | null | undefined,
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  return Number.isFinite(new Date(value).getTime()) ? value : null;
}

/**
 * Derives the time-only presentation facts for a session header. Runtime
 * states remain presentation details and never expand the persisted status
 * model.
 */
export function describeSessionGroupSummary(
  input: SessionGroupSummaryInput,
): SessionGroupSummaryDescriptor {
  if (input.state === "unavailable") {
    return {
      state: input.state,
      durationSeconds: null,
      lastActivityAt: null,
      endedAt: null,
    };
  }

  const startedAt = normalizeSessionTimestamp(input.startedAt);
  const endedAt = normalizeSessionTimestamp(input.endedAt);
  const lastActivityAt = normalizeSessionTimestamp(input.lastActivityAt);
  const now = normalizeSessionTimestamp(input.now);
  const durationEnd = isActiveSessionGroupState(input.state)
    ? (now ?? lastActivityAt)
    : (endedAt ?? lastActivityAt);
  const durationSeconds =
    startedAt !== null && durationEnd !== null && durationEnd >= startedAt
      ? Math.floor((durationEnd - startedAt) / 1_000)
      : null;

  return { state: input.state, durationSeconds, lastActivityAt, endedAt };
}

/** The stretch of a session that one heading covers. */
export interface SessionSpan {
  containsFirstBoundary: boolean;
  containsLastBoundary: boolean;
  firstActivityAt: number | null;
  lastActivityAt: number | null;
}

/**
 * What one heading says about its stretch of a session. Only the stretch that
 * holds the session's newest activity carries its live or final state.
 */
export function sessionSpanSummary(
  span: SessionSpan,
  { summary, runtimeState }: ModeSessionDescriptor,
  connected: boolean,
): SessionGroupSummaryInput {
  const isTail = span.containsLastBoundary;
  let state: SessionGroupPresentationState;
  if (!isTail) {
    state = "settledSegment";
  } else if (summary.status !== "active") {
    state = summary.status;
  } else {
    state = connected ? (runtimeState ?? "working") : "disconnected";
  }
  return {
    state,
    startedAt: span.containsFirstBoundary
      ? (summary.firstIncludedAt ?? span.firstActivityAt)
      : span.firstActivityAt,
    lastActivityAt: isTail ? summary.lastActivityAt : span.lastActivityAt,
    endedAt: isTail ? summary.endedAt : span.lastActivityAt,
  };
}

/**
 * Seeds visit-owned disclosure state. Callers retain this state through
 * completion and override it for explicit user or deep-link choices.
 */
export function defaultSessionGroupOpen(observedLive: boolean): boolean {
  return observedLive;
}
