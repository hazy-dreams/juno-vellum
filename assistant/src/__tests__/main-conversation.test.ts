import { beforeEach, describe, expect, test } from "bun:test";

import { clearAllConversations } from "../daemon/handlers/conversations.js";
import {
  createConversation,
  getConversation,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  ensureMainConversation,
  getMainConversationId,
} from "../persistence/main-conversation-store.js";
import { ROUTES } from "../runtime/routes/conversation-management-routes.js";
import { ConflictError } from "../runtime/routes/errors.js";

await initializeDb();

const call = async (operationId: string, args: object) =>
  ROUTES.find((route) => route.operationId === operationId)!.handler(args);

beforeEach(() => {
  getDb().run("DELETE FROM conversations");
  ensureMainConversation();
});

describe("the main conversation", () => {
  test("is created once", () => {
    const id = getMainConversationId();
    expect(id).not.toBeNull();
    ensureMainConversation();
    expect(getMainConversationId()).toBe(id);
  });

  test("is there again, empty, after everything is cleared", async () => {
    const before = getMainConversationId();
    await clearAllConversations();
    const after = getMainConversationId();
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  test.each(["deleteConversation", "archiveConversation"])(
    "%s refuses it",
    async (operationId) => {
      const id = getMainConversationId()!;
      for (const idOrKey of [id, "main"]) {
        await expect(
          call(operationId, { pathParams: { id: idOrKey } }),
        ).rejects.toThrow(ConflictError);
      }
      expect(getConversation(id)).toMatchObject({ archivedAt: null });
    },
  );

  test("is left out when many are archived at once", async () => {
    const id = getMainConversationId()!;
    createConversation({ id: "conv-side" });
    expect(
      await call("archiveConversationsBulk", {
        body: { conversationIds: [id, "conv-side"] },
      }),
    ).toEqual({ ok: true, archived: 1 });
    expect(getConversation(id)).toMatchObject({ archivedAt: null });
  });
});
