import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { WorkspaceMigration } from "./types.js";

const REMOVED_HEARTBEAT_KEYS = [
  "intervalMs",
  "cronExpression",
  "timezone",
  "activeHoursStart",
  "activeHoursEnd",
  "maxConsecutiveRuns",
  "maxDailyRuns",
  "disposition",
];

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

/** Deletes the keys from `parent[name]`, and `parent[name]` itself once empty. */
function removeKeys(
  parent: JsonObject | null,
  name: string,
  keys: string[],
): boolean {
  const child = asObject(parent?.[name]);
  const present = keys.filter((key) => child && key in child);
  if (!parent || !child || present.length === 0) {
    return false;
  }
  for (const key of present) {
    delete child[key];
  }
  if (Object.keys(child).length === 0) {
    delete parent[name];
  }
  return true;
}

/**
 * Remove the settings of the timed heartbeat from config.json.
 *
 * Heartbeats run in the main conversation once it has been quiet, on the
 * conversation's own model, so they have no interval, active hours, run caps or
 * model of their own. The config loader ignores the keys, but `GET /config`
 * serves the raw file. A saved `enabled` stays.
 */
export const removeHeartbeatScheduleSettingsMigration: WorkspaceMigration = {
  id: "165-remove-heartbeat-schedule-settings",
  description: "Remove the timed heartbeat's settings from config.json",
  run(workspaceDir: string): void {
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
    if (!config) {
      return;
    }

    const removedSettings = removeKeys(
      config,
      "heartbeat",
      REMOVED_HEARTBEAT_KEYS,
    );
    const removedCallSite = removeKeys(asObject(config.llm), "callSites", [
      "heartbeatAgent",
    ]);
    if (removedSettings || removedCallSite) {
      writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
    }
  },
  down(_workspaceDir: string): void {
    // Forward-only: the settings do not exist.
  },
};
