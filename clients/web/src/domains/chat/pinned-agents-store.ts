import { create } from "zustand";

import { useAcpRunStore } from "@/domains/chat/acp-run-store";
import type { ConversationActivityRow } from "@/domains/chat/hooks/use-conversation-activity";
import { useSubagentStore } from "@/domains/chat/subagent-store";
import { isActiveAcpStatus } from "@/utils/acp-run-status";
import { createSelectors } from "@/utils/create-selectors";
import { isActiveStatus } from "@/utils/subagent-status";

/**
 * Which agents belong to the control above the composer rather than to the one
 * in the transcript, so that each agent is in exactly one of the two.
 *
 * A running agent is always pinned. One that finishes stays pinned until the
 * user's next message goes through, because the result arriving is the moment
 * the control is worth looking at.
 *
 * In memory only, and an agent is held only if this client saw it running, so
 * a finished one loaded from history starts out in the transcript.
 */
interface PinnedAgentsState {
  /** Agents seen running and not yet released. */
  held: ReadonlySet<string>;
  /** Agents the mounted control is showing. Empty when none is mounted. */
  shown: ReadonlySet<string>;
}

interface PinnedAgentsActions {
  hold: (rows: ConversationActivityRow[]) => void;
  setShown: (rows: ConversationActivityRow[]) => void;
  /** Release `conversationId`'s finished agents. Running ones stay held. */
  releaseFinished: (conversationId: string) => void;
}

/** A row's key in both sets. Ids are only unique within a kind. */
export function pinnedAgentKey({ kind, id }: ConversationActivityRow): string {
  return `${kind}:${id}`;
}

function finishedKeys(conversationId: string): string[] {
  const subagents = Object.values(useSubagentStore.getState().byId)
    .filter(
      (entry) =>
        entry.parentConversationId === conversationId &&
        !isActiveStatus(entry.status),
    )
    .map((entry) => pinnedAgentKey({ kind: "subagent", id: entry.subagentId }));
  const acpRuns = Object.values(useAcpRunStore.getState().byId)
    .filter(
      (entry) =>
        entry.parentConversationId === conversationId &&
        !isActiveAcpStatus(entry.status),
    )
    .map((entry) =>
      pinnedAgentKey({ kind: "acp-run", id: entry.acpSessionId }),
    );
  return [...subagents, ...acpRuns];
}

const usePinnedAgentsStoreBase = create<
  PinnedAgentsState & PinnedAgentsActions
>((set) => ({
  held: new Set<string>(),
  shown: new Set<string>(),
  hold: (rows) =>
    set((state) => {
      const added = rows
        .map(pinnedAgentKey)
        .filter((key) => !state.held.has(key));
      return added.length === 0
        ? state
        : { held: new Set([...state.held, ...added]) };
    }),
  setShown: (rows) => set({ shown: new Set(rows.map(pinnedAgentKey)) }),
  releaseFinished: (conversationId) =>
    set((state) => {
      const finished = finishedKeys(conversationId).filter((key) =>
        state.held.has(key),
      );
      if (finished.length === 0) {
        return state;
      }
      const held = new Set(state.held);
      for (const key of finished) {
        held.delete(key);
      }
      return { held };
    }),
}));

export const usePinnedAgentsStore = createSelectors(usePinnedAgentsStoreBase);
