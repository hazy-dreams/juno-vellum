import { useConversationStore } from "@/stores/conversation-store";

/**
 * Mint a client-side conversation key for a chat that does not exist yet, and
 * record it as a draft.
 *
 * Registering here rather than at each call site keeps the two in lockstep:
 * every path that invents a key (cold launch, new chat, onboarding, voice,
 * app viewer) is minting a draft by definition, so none of them can forget.
 */
export function createDraftConversationId(): string {
  const conversationId =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : // crypto.randomUUID is ubiquitous in modern browsers, but guard for edge
        // cases (older Safari / non-secure context) so draft creation does not
        // hard-crash.
        `draft-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  useConversationStore.getState().registerDraftConversationId(conversationId);
  return conversationId;
}
