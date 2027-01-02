/**
 * One thought often arrives as two texts, and some apps split it themselves:
 * an iPhone sends words and a link a second apart. When the second was sent
 * that soon after the first and none of the first's reply is out yet, the
 * draft is dropped and the second text's turn answers both.
 */
import { createAbortReason } from "../util/abort-reasons.js";
import { sameTrustIdentity, type TrustContext } from "./trust-context-types.js";

const QUICK_FOLLOW_UP_MS = 2_000;

interface UnansweredText {
  sender: TrustContext;
  /** When the person sent it, not when it arrived. Epoch milliseconds. */
  sentAt: number;
}

/** Per conversation, the newest text while none of its reply is out. */
const unanswered = new Map<
  string,
  UnansweredText & { dropDraft: AbortController }
>();

/**
 * Track a text as it arrives. `signal` aborts when a quick follow-up takes over
 * answering it. Call `replyStarted` once part of its reply is out or its turn
 * is over.
 */
export function trackUnansweredText(
  conversationId: string,
  text: UnansweredText,
): { signal: AbortSignal; replyStarted: () => void } {
  const previous = unanswered.get(conversationId);
  if (
    previous &&
    sameTrustIdentity(previous.sender, text.sender) &&
    Math.abs(text.sentAt - previous.sentAt) <= QUICK_FOLLOW_UP_MS
  ) {
    previous.dropDraft.abort(
      createAbortReason(
        "answered_with_next_message",
        "trackUnansweredText",
        conversationId,
      ),
    );
  }
  const tracked = { ...text, dropDraft: new AbortController() };
  unanswered.set(conversationId, tracked);
  return {
    signal: tracked.dropDraft.signal,
    replyStarted: () => {
      if (unanswered.get(conversationId) === tracked) {
        unanswered.delete(conversationId);
      }
    },
  };
}
