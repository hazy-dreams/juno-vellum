/**
 * The subagents a message spawned, shown where it spawned them.
 *
 * Renders the SAME control as the row above the composer ({@link AgentsControl}):
 * the stacked agent marks, opening the same list of sessions, so one set of
 * agents has one appearance wherever it is met.
 *
 * An agent the composer's control is showing is left out here, so each is in
 * one place at a time (see {@link usePinnedAgentsStore}).
 */

import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";

import { AgentsControl } from "@/domains/chat/components/agents-control";
import {
  pinnedAgentKey,
  usePinnedAgentsStore,
} from "@/domains/chat/pinned-agents-store";
import { useSubagentStore } from "@/domains/chat/subagent-store";
import { isActiveStatus } from "@/utils/subagent-status";

import type { ConversationActivity } from "@/domains/chat/hooks/use-conversation-activity";

export interface SubagentSpawnGroupProps {
  subagentIds: string[];
  onSubagentClick?: (subagentId: string) => void;
  onStopSubagent?: (subagentId: string) => void;
}

export function SubagentSpawnGroup({
  subagentIds,
  onSubagentClick,
  onStopSubagent,
}: SubagentSpawnGroupProps) {
  const visibleIds = usePinnedAgentsStore(
    useShallow((s) =>
      subagentIds.filter(
        (id) => !s.shown.has(pinnedAgentKey({ kind: "subagent", id })),
      ),
    ),
  );

  // Subscribe to just these ids' statuses, so another subagent's token stream
  // doesn't re-render this row.
  const statuses = useSubagentStore((s) =>
    visibleIds.map((id) => s.byId[id]?.status).join("|"),
  );

  const activity = useMemo<ConversationActivity>(() => {
    const byId = useSubagentStore.getState().byId;
    const running: ConversationActivity["running"] = [];
    const completed: ConversationActivity["completed"] = [];
    for (const id of visibleIds) {
      const status = byId[id]?.status;
      // An unknown status is treated as still working: a spawn whose entry has
      // not landed yet is in flight, not finished.
      const row = { kind: "subagent" as const, id };
      if (status === undefined || isActiveStatus(status)) {
        running.push(row);
      } else {
        completed.push(row);
      }
    }
    return { running, completed, total: running.length + completed.length };
    // `statuses` is the subscription; `byId` is read fresh so the memo doesn't
    // hold a stale map.
  }, [visibleIds, statuses]);

  if (visibleIds.length === 0) {
    return null;
  }

  return (
    <div className="flex w-full">
      <AgentsControl
        activity={activity}
        data-testid="subagent-spawn-group-trigger"
        onOpenRow={(_kind, id) => onSubagentClick?.(id)}
        onStopRow={
          onStopSubagent ? (_kind, id) => onStopSubagent(id) : undefined
        }
      />
    </div>
  );
}
