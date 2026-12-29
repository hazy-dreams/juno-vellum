import { type DrizzleDb, getSqliteFrom } from "../db-connection.js";
import { tableHasColumn } from "./schema-introspection.js";

/**
 * The user message a heartbeat ran for. Unique, so each message gets at most
 * one. NULL on runs that weren't started by the quiet timer.
 */
export function migrateHeartbeatRunsUserMessage(database: DrizzleDb): void {
  const raw = getSqliteFrom(database);
  if (!tableHasColumn(database, "heartbeat_runs", "user_message_id")) {
    raw.exec("ALTER TABLE heartbeat_runs ADD COLUMN user_message_id TEXT");
  }
  raw.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_heartbeat_runs_user_message_id ON heartbeat_runs (user_message_id)",
  );
}
