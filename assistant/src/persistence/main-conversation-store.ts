/**
 * The main conversation: the one ongoing chat between the user and the
 * assistant. It exists from the first start and can't be deleted or archived.
 * It is the conversation the key `main` points at.
 */
import {
  getConversationByKey,
  getOrCreateConversation,
} from "./conversation-key-store.js";

const MAIN_CONVERSATION_KEY = "main";

/**
 * Creates the main conversation if there is none. Only call it once migrations
 * have succeeded, because one of them picks an existing conversation for it.
 */
export function ensureMainConversation(): void {
  getOrCreateConversation(MAIN_CONVERSATION_KEY, {
    title: "Main chat",
    origin: "vellum",
    deferBootstrapCleanup: true,
  });
}

/** Null only when the database failed to migrate at startup. */
export function getMainConversationId(): string | null {
  return getConversationByKey(MAIN_CONVERSATION_KEY)?.conversationId ?? null;
}
