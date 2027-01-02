import { describe, expect, test } from "bun:test";

import { createDraftConversationId } from "@/domains/chat/utils/conversation-selection";
import { useConversationStore } from "@/stores/conversation-store";

describe("createDraftConversationId", () => {
  test("registers the minted key as a draft", () => {
    useConversationStore.getState().reset();

    const conversationId = createDraftConversationId();

    expect(
      useConversationStore.getState().draftConversationIds.has(conversationId),
    ).toBe(true);
  });

  test("registers every key it mints, so concurrent drafts both count", () => {
    useConversationStore.getState().reset();

    const first = createDraftConversationId();
    const second = createDraftConversationId();

    expect(first).not.toBe(second);
    expect(useConversationStore.getState().draftConversationIds).toEqual(
      new Set([first, second]),
    );
  });
});
