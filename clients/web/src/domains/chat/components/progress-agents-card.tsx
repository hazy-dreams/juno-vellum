/**
 * The agents control above the composer: the agents working now, and the ones
 * that finished since the user's last message.
 *
 * The same {@link AgentsControl} the transcript renders inline, handed the
 * conversation's rows instead of one message's. Its job is reach: the agents
 * are still working long after the turn that spawned them has scrolled away.
 * An agent shown here is hidden from the transcript's control, and goes back
 * there once it is released (see {@link usePinnedAgentsStore}).
 */

import { AnimatePresence } from "motion/react";
import { useEffect, useLayoutEffect, useMemo } from "react";

import { AgentsControl } from "@/domains/chat/components/agents-control";
import { SideControlPresence } from "@/domains/chat/components/side-control-presence";
import {
  useConversationActivity,
  type ConversationActivity,
} from "@/domains/chat/hooks/use-conversation-activity";
import {
  pinnedAgentKey,
  usePinnedAgentsStore,
} from "@/domains/chat/pinned-agents-store";

export function ProgressAgentsCard({
  conversationId,
}: {
  conversationId: string;
}) {
  const { running, completed: allCompleted } =
    useConversationActivity(conversationId);
  const held = usePinnedAgentsStore.use.held();
  const hold = usePinnedAgentsStore.use.hold();
  const setShown = usePinnedAgentsStore.use.setShown();

  const activity = useMemo<ConversationActivity>(() => {
    const completed = allCompleted.filter((row) =>
      held.has(pinnedAgentKey(row)),
    );
    return { running, completed, total: running.length + completed.length };
  }, [running, allCompleted, held]);

  useEffect(() => hold(running), [hold, running]);

  // Before paint, so an agent moving between the two controls is never drawn
  // in both or in neither.
  useLayoutEffect(
    () => setShown([...activity.running, ...activity.completed]),
    [setShown, activity],
  );
  useLayoutEffect(() => () => setShown([]), [setShown]);

  return (
    // The presence wrapper is INSIDE this component's own `AnimatePresence`, so
    // the control plays its exit rather than vanishing between frames.
    <AnimatePresence>
      {activity.total > 0 ? (
        <SideControlPresence>
          <AgentsControl
            activity={activity}
            data-testid="progress-agents-toggle"
          />
        </SideControlPresence>
      ) : null}
    </AnimatePresence>
  );
}
