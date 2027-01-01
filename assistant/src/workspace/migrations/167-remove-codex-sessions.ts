import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { WorkspaceMigration } from "./types.js";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function removeCodexSetting(workspaceDir: string): void {
  const configPath = join(workspaceDir, "config.json");
  if (!existsSync(configPath)) {
    return;
  }
  let config: JsonObject | null;
  try {
    config = asObject(JSON.parse(readFileSync(configPath, "utf-8")));
  } catch {
    return;
  }
  const llm = asObject(config?.llm);
  if (llm && "codex" in llm) {
    delete llm.codex;
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  }
}

/**
 * Remove what ChatGPT chats left behind while they ran in Codex: its records
 * of them, each conversation's pointer to its record, and the setting that
 * named the program. Nothing else would delete a record along with its
 * conversation. The chats go on from Vellum's own history.
 */
export const removeCodexSessionsMigration: WorkspaceMigration = {
  id: "167-remove-codex-sessions",
  description: "Remove Codex's records of ChatGPT chats",
  run(workspaceDir: string): void {
    rmSync(join(workspaceDir, "data", "codex"), {
      recursive: true,
      force: true,
    });
    const conversationsDir = join(workspaceDir, "conversations");
    if (existsSync(conversationsDir)) {
      for (const entry of readdirSync(conversationsDir, {
        withFileTypes: true,
      })) {
        if (entry.isDirectory()) {
          const directory = join(conversationsDir, entry.name);
          rmSync(join(directory, ".codex-session.json"), { force: true });
          rmSync(join(directory, ".codex-session.jsonl"), { force: true });
        }
      }
    }
    removeCodexSetting(workspaceDir);
  },
  down(_workspaceDir: string): void {
    // Forward-only: Codex starts a new session from Vellum's history.
  },
};
