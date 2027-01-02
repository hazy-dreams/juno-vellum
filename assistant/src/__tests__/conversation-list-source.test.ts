/**
 * Tests for the `source` discriminator on GET /v1/conversations.
 *
 * The conversation-list HTTP response must include the `source` field for
 * each conversation so the macOS sidebar (and other clients) can filter
 * and group conversations by their origin (e.g. user, auto-analysis).
 *
 * Covers:
 *   - Every listed conversation carries a `source` field.
 *   - Conversations created without an explicit source default to `"user"`.
 *   - Conversations seeded with a non-default source (e.g. `"auto-analysis"`)
 *     are returned with that value reflected verbatim.
 */
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("../config/env.js", () => ({
  getGatewayInternalBaseUrl: () => "http://127.0.0.1:7830",
  getGatewayPort: () => 7830,
  getRuntimeGatewayOriginSecret: () => undefined,
  getIngressPublicBaseUrl: () => undefined,
  setIngressPublicBaseUrl: () => {},
}));

import { createConversation } from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  ASSISTANT_URL,
  type RuntimeTestServer,
  serveRuntime,
} from "../runtime/__tests__/runtime-test-server.js";
import { mintActorToken } from "../runtime/__tests__/runtime-ws-test-utils.js";
import { resetDbForTesting } from "./db-test-helpers.js";

await initializeDb();

type ConversationSummary = {
  id: string;
  title: string;
  source: string;
  conversationType: string;
};

const AUTH_HEADERS = { Authorization: `Bearer ${mintActorToken()}` };

describe("GET /v1/conversations includes source discriminator", () => {
  let server: RuntimeTestServer;

  beforeEach(async () => {
    await server?.stop();
    clearTables();
  });

  afterAll(async () => {
    await server?.stop();
    resetDbForTesting();
  });

  test("returns source for every listed conversation", async () => {
    createConversation("First conversation");
    createConversation("Second conversation");
    await startServer();

    const response = await server.fetch(url("/conversations"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      conversations: ConversationSummary[];
    };
    expect(body.conversations.length).toBeGreaterThanOrEqual(2);
    for (const conversation of body.conversations) {
      expect(typeof conversation.source).toBe("string");
      expect(conversation.source.length).toBeGreaterThan(0);
    }
  });

  test('defaults source to "user" for conversations created without an explicit source', async () => {
    const created = createConversation("Default-source conversation");
    await startServer();

    const response = await server.fetch(url("/conversations"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      conversations: ConversationSummary[];
    };
    const listed = body.conversations.find((item) => item.id === created.id);
    expect(listed).toBeDefined();
    expect(listed?.source).toBe("user");
  });

  test('reflects a custom source (e.g. "auto-analysis") verbatim', async () => {
    const created = createConversation({
      title: "Auto-analysis conversation",
      source: "auto-analysis",
    });
    await startServer();

    const response = await server.fetch(url("/conversations"), {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      conversations: ConversationSummary[];
    };
    const listed = body.conversations.find((item) => item.id === created.id);
    expect(listed).toBeDefined();
    expect(listed?.source).toBe("auto-analysis");
  });

  function clearTables(): void {
    const db = getDb();
    db.run("DELETE FROM conversation_assistant_attention_state");
    db.run("DELETE FROM external_conversation_bindings");
    db.run("DELETE FROM conversation_keys");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
  }

  async function startServer(): Promise<void> {
    server = await serveRuntime();
  }

  function url(pathname: string): string {
    return `${ASSISTANT_URL}/v1${pathname}`;
  }
});
