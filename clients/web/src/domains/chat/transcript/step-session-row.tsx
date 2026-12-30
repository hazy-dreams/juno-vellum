import { createContext, useContext, useEffect, type ReactNode } from "react";

import { ClockedSessionGroupRow } from "./session-group-row";
import type { StepSession } from "./step-sessions";
import type { SessionDisclosureState } from "./use-session-disclosure-state";

/**
 * The conversation visit's disclosure choices. A reply's row remounts when the
 * next message moves it into history, so its choice is kept here.
 */
export const SessionDisclosureContext = createContext<SessionDisclosureState>({
  isSessionOpen: () => false,
  observeLiveSession: () => {},
  setSessionOpen: () => {},
});

/** The browser or computer-use heading over one reply's steps. */
export function StepSessionRow({
  messageId,
  session,
  watchedLive,
  children,
}: {
  /** Keys the disclosure, since each reply in a session opens on its own. */
  messageId: string;
  session: StepSession;
  /** Whether the reader watched the reply arrive, which leaves it open. */
  watchedLive: boolean;
  children: ReactNode;
}) {
  const disclosure = useContext(SessionDisclosureContext);
  const { observeLiveSession } = disclosure;
  useEffect(() => {
    if (watchedLive) {
      observeLiveSession(messageId);
    }
  }, [watchedLive, observeLiveSession, messageId]);

  return (
    <ClockedSessionGroupRow
      mode={session.mode}
      summary={session.summary}
      clockNow={session.clockNow}
      open={
        watchedLive
          ? !disclosure.isSessionExplicitlyClosed?.(messageId)
          : disclosure.isSessionOpen(messageId)
      }
      onOpenChange={(open) => disclosure.setSessionOpen(messageId, open)}
      spaceBefore={false}
      spaceAfter={false}
    >
      {children}
    </ClockedSessionGroupRow>
  );
}
