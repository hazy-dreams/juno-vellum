import type { QueryClient } from "@tanstack/react-query";

import { conversationsMainGet } from "@/generated/daemon/sdk.gen";
import {
  ApiError,
  assertHasResponse,
  extractErrorMessage,
} from "@/utils/api-errors";

const LOAD_FAILED = "Failed to fetch the main conversation.";

/**
 * The id of the assistant's main chat, or `null` from an assistant that
 * predates it. `gcTime: 0` because clearing all chats gives the main chat a
 * new id.
 */
export function fetchMainConversationId(
  queryClient: QueryClient,
  assistantId: string,
): Promise<string | null> {
  return queryClient.fetchQuery({
    queryKey: ["main-conversation-id", assistantId],
    queryFn: async ({ signal }) => {
      const { data, error, response } = await conversationsMainGet({
        path: { assistant_id: assistantId },
        throwOnError: false,
        signal,
      });
      assertHasResponse(response, error, LOAD_FAILED);
      if (response.status === 404) {
        return null;
      }
      if (!data) {
        throw new ApiError(
          response.status,
          extractErrorMessage(error, response, LOAD_FAILED),
        );
      }
      return data.conversation.id;
    },
    staleTime: 0,
    gcTime: 0,
  });
}
