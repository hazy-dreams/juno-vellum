/**
 * Typing "stop" does what the Stop button does, for chats that have no button.
 * The message is still delivered, so the assistant can answer it.
 */
import { findConversation } from "./conversation-registry.js";
import { cancelGeneration } from "./handlers/conversations.js";
import { sameTrustIdentity, type TrustContext } from "./trust-context-types.js";
import { mayCutTurnShort } from "./waiting-channel-turns.js";

/** The whole message, with an optional leading mention or slash. */
const STOP_MESSAGE = /^(?:<@[^>\s]+>\s*)?\/?stop[\s.!]*$/i;

export function isStopMessage(content: string): boolean {
  return STOP_MESSAGE.test(content.trim());
}

/**
 * Stop the running turn and the helpers this conversation started. Returns
 * whether a turn was running.
 */
export function stopRunningWork(conversationId: string): boolean {
  const conversation = findConversation(conversationId);
  const wasProcessing = conversation?.isProcessing() === true;
  // Held with no controller is a live history rewrite such as `/compact`.
  // Cancelling would release its lock while it is still writing.
  if (!conversation || (wasProcessing && !conversation.abortController)) {
    return false;
  }
  cancelGeneration(conversationId);
  return wasProcessing;
}

let lastArrival = 0;

/** A number for a channel message as it arrives, higher than any before it. */
export function nextArrival(): number {
  return ++lastArrival;
}

/** Per conversation, each sender's latest stop. */
const stops = new Map<string, Array<{ sender: TrustContext; at: number }>>();

/**
 * Remember a stop, for messages that arrived before it and have not started.
 * They can be in line, or still loading history or transcribing audio.
 */
export function recordStop(
  conversationId: string,
  sender: TrustContext,
  at: number,
): void {
  const others = (stops.get(conversationId) ?? []).filter(
    (stop) => !sameTrustIdentity(stop.sender, sender),
  );
  stops.set(conversationId, [...others, { sender, at }]);
}

/** Whether a stop that covers this sender's message arrived after it. */
export function wasStoppedSince(
  conversationId: string,
  sender: TrustContext,
  arrival: number,
): boolean {
  return (stops.get(conversationId) ?? []).some(
    (stop) => stop.at > arrival && mayCutTurnShort(stop.sender, sender),
  );
}
