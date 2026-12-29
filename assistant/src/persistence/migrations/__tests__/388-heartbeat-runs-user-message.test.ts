import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import * as schema from "../../schema/index.js";
import { migrateHeartbeatRunsUserMessage } from "../388-heartbeat-runs-user-message.js";

test("keeps old runs, allows one run per user message, and is idempotent", () => {
  const sqlite = new Database(":memory:");
  try {
    sqlite.exec("CREATE TABLE heartbeat_runs (id TEXT PRIMARY KEY)");
    sqlite.exec("INSERT INTO heartbeat_runs VALUES ('old-1'), ('old-2')");
    const db = drizzle(sqlite, { schema });
    migrateHeartbeatRunsUserMessage(db);
    migrateHeartbeatRunsUserMessage(db);
    expect(sqlite.query("SELECT * FROM heartbeat_runs").all()).toEqual([
      { id: "old-1", user_message_id: null },
      { id: "old-2", user_message_id: null },
    ]);

    sqlite.exec("INSERT INTO heartbeat_runs VALUES ('run-1', 'msg-1')");
    expect(() =>
      sqlite.exec("INSERT INTO heartbeat_runs VALUES ('run-2', 'msg-1')"),
    ).toThrow("UNIQUE");
  } finally {
    sqlite.close();
  }
});
