import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { removeHeartbeatScheduleSettingsMigration } from "../workspace/migrations/165-remove-heartbeat-schedule-settings.js";

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "vellum-migration-165-"));
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

function migrate(config: string): string {
  const path = join(workspaceDir, "config.json");
  writeFileSync(path, config);
  removeHeartbeatScheduleSettingsMigration.run(workspaceDir);
  return readFileSync(path, "utf-8");
}

describe("165-remove-heartbeat-schedule-settings migration", () => {
  test("removes only the old settings and keeps the on/off choice", () => {
    const migrated = migrate(
      JSON.stringify({
        heartbeat: {
          enabled: true,
          intervalMs: 3_600_000,
          cronExpression: null,
          timezone: null,
          activeHoursStart: 8,
          activeHoursEnd: 22,
          maxConsecutiveRuns: 3,
          maxDailyRuns: 5,
          disposition: "Be brief.",
        },
        llm: {
          activeProfile: "main",
          callSites: {
            heartbeatAgent: { profile: "helper" },
            subagentSpawn: { profile: "helper" },
          },
        },
        other: true,
      }),
    );
    expect(JSON.parse(migrated)).toEqual({
      heartbeat: { enabled: true },
      llm: {
        activeProfile: "main",
        callSites: { subagentSpawn: { profile: "helper" } },
      },
      other: true,
    });
    expect(migrate(migrated)).toBe(migrated);
  });

  test("removes blocks that end up empty", () => {
    const migrated = migrate(
      JSON.stringify({
        heartbeat: { intervalMs: 60_000 },
        llm: { callSites: { heartbeatAgent: {} } },
      }),
    );
    expect(JSON.parse(migrated)).toEqual({ llm: {} });
  });

  test.each([
    '{"heartbeat":{"enabled":false,"quietMinutes":20}}',
    '{"heartbeat":[],"llm":{"callSites":[]}}',
    '{"llm":null}',
    "[]",
    "not json",
  ])("leaves %s untouched", (config) => {
    expect(migrate(config)).toBe(config);
  });
});
