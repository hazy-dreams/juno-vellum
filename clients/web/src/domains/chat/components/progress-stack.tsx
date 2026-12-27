/**
 * The chat's ambient status controls: Progress and Agents.
 *
 * Two bare pills in a row above the composer, each opening its own panel (a
 * popover on a pointer device, a bottom sheet on a touch phone, via
 * {@link AdaptivePopover}). Neither carries a label: they sit together in one
 * cluster, and at that size a word apiece turned a glanceable row into a
 * sentence. Each self-sources and self-hides, so this only groups them.
 *
 * The row sits in flow, on top of everything docked to the composer, so
 * it stays put while the transcript scrolls and never covers a message.
 *
 * Assets is deliberately NOT here. It belongs to the conversation as a whole
 * rather than to a moment in it, and it lives in the header cluster.
 */

import { useLocation } from "react-router";
import type { CSSProperties } from "react";

import { ProgressAgentsCard } from "@/domains/chat/components/progress-agents-card";
import { ProgressCard } from "@/domains/chat/components/progress-card";
import { isPopoutWindow } from "@/runtime/popout-window";
import { useConversationStore } from "@/stores/conversation-store";
import { useTranslation } from "@/i18n";

export function ProgressStack() {
  const { t } = useTranslation("chat");
  const location = useLocation();
  const conversationId = useConversationStore.use.activeConversationId();

  // A pop-out has no header and carries every process kind in its own
  // `ActiveProcessOverlay` row (see `POPOUT_OVERLAY_PROCESS_KINDS`), so a
  // cluster here would report the same subagents and ACP runs a second time.
  if (isPopoutWindow(location.search)) {
    return null;
  }

  return (
    // `--side-control-size` drops these to the composer controls' 32px, so the
    // two strips read as one set.
    <div
      aria-label={t("progressRail.railAria")}
      className="flex flex-row items-center gap-1.5"
      style={{ "--side-control-size": "32px" } as CSSProperties}
    >
      <ProgressCard />
      {conversationId ? (
        <ProgressAgentsCard conversationId={conversationId} />
      ) : null}
    </div>
  );
}
