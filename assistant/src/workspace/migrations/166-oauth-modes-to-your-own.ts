import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { WorkspaceMigration } from "./types.js";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

/**
 * Move Google and Notion sign-in to the user's own OAuth app.
 *
 * Their mode used to default to "managed", and the config loader writes
 * defaults into config.json, so existing workspaces hold that value on disk.
 */
export const oauthModesToYourOwnMigration: WorkspaceMigration = {
  id: "166-oauth-modes-to-your-own",
  description: "Set Google and Notion sign-in to your own OAuth app",
  run(workspaceDir: string): void {
    const configPath = join(workspaceDir, "config.json");
    if (!existsSync(configPath)) {
      return;
    }

    // Read outside the try, so a failed read reaches the runner and is retried.
    const raw = readFileSync(configPath, "utf-8");
    let config: JsonObject | null;
    try {
      config = asObject(JSON.parse(raw));
    } catch {
      return;
    }

    const services = asObject(config?.services);
    let changed = false;
    for (const key of ["google-oauth", "notion-oauth"]) {
      const service = asObject(services?.[key]);
      if (service?.mode === "managed") {
        service.mode = "your-own";
        changed = true;
      }
    }
    if (changed) {
      // Renamed into place so an interrupted write cannot truncate config.json.
      const tmpPath = `${configPath}.migration-166.tmp`;
      writeFileSync(tmpPath, JSON.stringify(config, null, 2) + "\n");
      renameSync(tmpPath, configPath);
    }
  },
  retryFailedCheckpoint: true,
  down(_workspaceDir: string): void {
    // Forward-only: there is no managed sign-in to return to.
  },
};
