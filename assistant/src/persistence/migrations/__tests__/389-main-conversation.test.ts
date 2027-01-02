import { Database } from "bun:sqlite";
import { beforeEach, expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "../../schema/index.js";
import { migrateMainConversation } from "../389-main-conversation.js";

let sqlite: Database;

beforeEach(() => {
  sqlite = new Database(":memory:");
  sqlite.exec(/*sql*/ `
    CREATE TABLE conversations (id TEXT PRIMARY KEY, archived_at INTEGER);
    CREATE TABLE conversation_keys (
      id TEXT PRIMARY KEY,
      conversation_key TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE external_conversation_bindings (
      conversation_id TEXT PRIMARY KEY,
      source_channel TEXT NOT NULL
    );
    CREATE TABLE messages (conversation_id TEXT, role TEXT, metadata TEXT);
  `);
});

const from = (trustClass: string) =>
  JSON.stringify({ provenanceTrustClass: trustClass });

function addChat(
  id: string,
  channel: string,
  userMessages: Array<string | null>,
): void {
  sqlite.run("INSERT INTO external_conversation_bindings VALUES (?, ?)", [
    id,
    channel,
  ]);
  for (const metadata of userMessages) {
    sqlite.run("INSERT INTO messages VALUES (?, 'user', ?)", [id, metadata]);
  }
}

function migrate(): string | null {
  migrateMainConversation(drizzle(sqlite, { schema }));
  return (
    sqlite
      .query<
        { conversation_id: string },
        []
      >("SELECT conversation_id FROM conversation_keys WHERE conversation_key = 'main'")
      .get()?.conversation_id ?? null
  );
}

test("picks the owner's iMessage chat, even with a few messages it can't place", () => {
  addChat("conv-contact", "imessage", [
    from("trusted_contact"),
    from("trusted_contact"),
    from("trusted_contact"),
    from("guardian"),
  ]);
  addChat("conv-owner", "imessage", [
    from("unknown"),
    null,
    "not json",
    ...Array(5).fill(from("guardian")),
  ]);
  addChat("conv-slack", "slack", Array(9).fill(from("guardian")));
  expect(migrate()).toBe("conv-owner");
});

test("never picks another person's chat, even if the assistant wrote there as the owner", () => {
  addChat("conv-contact", "imessage", [from("trusted_contact")]);
  for (let i = 0; i < 5; i++) {
    sqlite.run("INSERT INTO messages VALUES ('conv-contact', 'assistant', ?)", [
      from("guardian"),
    ]);
  }
  expect(migrate()).toBeNull();
});

test("keeps the main conversation there already is", () => {
  sqlite.run(
    "INSERT INTO conversation_keys VALUES ('key-1', 'main', 'conv-main', 1)",
  );
  addChat("conv-owner", "imessage", [from("guardian")]);
  expect(migrate()).toBe("conv-main");
});

test("reopens the chat it picks, and only that one", () => {
  addChat("conv-owner", "imessage", [from("guardian")]);
  sqlite.exec(
    "INSERT INTO conversations VALUES ('conv-owner', 5), ('side', 5)",
  );
  expect(migrate()).toBe("conv-owner");
  expect(
    sqlite
      .query("SELECT id FROM conversations WHERE archived_at IS NULL")
      .all(),
  ).toEqual([{ id: "conv-owner" }]);
});
