import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { removeCodexSessionsMigration } from "../workspace/migrations/167-remove-codex-sessions.js";

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "vellum-migration-167-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function write(path: string, content = "{}"): void {
  const file = join(workspaceDir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

test("removes Codex's records and nothing else, also when run again", () => {
  write("data/codex/sessions/2026/12/record.jsonl");
  write("data/db/assistant.db");
  write("conversations/.DS_Store");
  write("conversations/chat/.codex-session.json");
  write("conversations/chat/.codex-session.jsonl");
  write("conversations/chat/messages.jsonl");
  write(
    "config.json",
    JSON.stringify({
      llm: { codex: { executablePath: "/opt/codex" }, activeProfile: "main" },
      other: true,
    }),
  );

  for (let run = 0; run < 2; run++) {
    removeCodexSessionsMigration.run(workspaceDir);

    expect(readdirSync(join(workspaceDir, "data"))).toEqual(["db"]);
    expect(readdirSync(join(workspaceDir, "conversations/chat"))).toEqual([
      "messages.jsonl",
    ]);
    expect(existsSync(join(workspaceDir, "conversations/.DS_Store"))).toBe(
      true,
    );
    expect(
      JSON.parse(readFileSync(join(workspaceDir, "config.json"), "utf8")),
    ).toEqual({ llm: { activeProfile: "main" }, other: true });
  }
});

test("leaves a workspace without any of it alone", () => {
  removeCodexSessionsMigration.run(workspaceDir);
  expect(readdirSync(workspaceDir)).toEqual([]);
});
