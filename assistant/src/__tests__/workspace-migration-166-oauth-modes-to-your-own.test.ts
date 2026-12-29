import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { oauthModesToYourOwnMigration } from "../workspace/migrations/166-oauth-modes-to-your-own.js";

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "vellum-migration-166-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function migrate(config: string): string {
  const path = join(workspaceDir, "config.json");
  writeFileSync(path, config);
  oauthModesToYourOwnMigration.run(workspaceDir);
  return readFileSync(path, "utf-8");
}

describe("166-oauth-modes-to-your-own migration", () => {
  test("moves only Google and Notion off managed sign-in", () => {
    const migrated = migrate(
      JSON.stringify({
        services: {
          "google-oauth": { mode: "managed" },
          "notion-oauth": { mode: "managed" },
          tts: { provider: "deepgram" },
        },
        other: true,
      }),
    );
    expect(JSON.parse(migrated)).toEqual({
      services: {
        "google-oauth": { mode: "your-own" },
        "notion-oauth": { mode: "your-own" },
        tts: { provider: "deepgram" },
      },
      other: true,
    });
    expect(migrate(migrated)).toBe(migrated);
  });

  test("leaves an unreadable or unaffected config alone", () => {
    for (const config of ["{ not json", '{"services":{}}', "{}"]) {
      expect(migrate(config)).toBe(config);
    }
  });
});
