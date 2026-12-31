/**
 * Typing "stop" does what the Stop button does, for chats that have no button.
 * The message is still delivered, so the assistant can answer it.
 */
import { findConversation } from "./conversation-registry.js";
import { cancelGeneration } from "./handlers/conversations.js";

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
