import type { QueryClient } from "@tanstack/react-query";

import {
  ConversationNotFoundError,
  fetchConversationDetail,
} from "@/utils/fetch-conversation-detail";

/** The assistant resolves this key wherever it takes a conversation id. */
const MAIN_CONVERSATION_KEY = "main";

/**
 * The id of the assistant's main chat, or `null` from an assistant that
 * predates it.
 *
 * Runs through `fetchQuery` for the app's retry policy, which the detail read
 * turns off. `gcTime: 0` because clearing all chats gives the main chat a new
 * id.
 */
export function fetchMainConversationId(
  queryClient: QueryClient,
  assistantId: string,
): Promise<string | null> {
  return queryClient.fetchQuery({
    queryKey: ["main-conversation-id", assistantId],
    queryFn: async () => {
      try {
        const conversation = await fetchConversationDetail(
          queryClient,
          assistantId,
          MAIN_CONVERSATION_KEY,
        );
        return conversation.conversationId;
      } catch (error) {
        if (error instanceof ConversationNotFoundError) {
          return null;
        }
        throw error;
      }
    },
    staleTime: 0,
    gcTime: 0,
  });
}
