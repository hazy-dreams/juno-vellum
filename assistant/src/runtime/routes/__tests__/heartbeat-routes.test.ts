/**
 * Asserts `updateHeartbeatConfig` persists only user-set heartbeat fields to
 * `config.json` and surfaces the resolved (post-default) values via the
 * response payload.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { invalidateConfigCache } from "../../../config/loader.js";
import { initializeDb } from "../../../persistence/db-init.js";
import { ROUTES } from "../heartbeat-routes.js";
import type { RouteDefinition } from "../types.js";

// ─── Setup ─────────────────────────────────────────────────────────────────

await initializeDb();

let workspaceDir: string;
let origWorkspaceDir: string | undefined;
let configPath: string;

function findHandler(operationId: string): RouteDefinition["handler"] {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`Route ${operationId} not found`);
  }
  return route.handler;
}

function readConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(configPath, "utf-8"));
}

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "vellum-hbr-"));
  origWorkspaceDir = process.env.VELLUM_WORKSPACE_DIR;
  process.env.VELLUM_WORKSPACE_DIR = workspaceDir;
  configPath = join(workspaceDir, "config.json");
  invalidateConfigCache();
});

afterEach(() => {
  if (origWorkspaceDir === undefined) {
    delete process.env.VELLUM_WORKSPACE_DIR;
  } else {
    process.env.VELLUM_WORKSPACE_DIR = origWorkspaceDir;
  }
  invalidateConfigCache();
  try {
    rmSync(workspaceDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

// ─── Tests ─────────────────────────────────────────────────────────────────

describe("updateHeartbeatConfig handler", () => {
  test("persists only user-set fields when starting from a config with no heartbeat block", async () => {
    writeFileSync(
      configPath,
      JSON.stringify({ provider: "anthropic" }, null, 2) + "\n",
    );

    const handler = findHandler("updateHeartbeatConfig");
    const result = await handler({ body: { enabled: true } });

    // On-disk: only user-set heartbeat fields, no schema defaults baked in.
    const onDisk = readConfig();
    expect(onDisk).toEqual({
      provider: "anthropic",
      heartbeat: { enabled: true },
    });

    // The response has the defaults, read back from the new file.
    expect(result).toMatchObject({
      success: true,
      enabled: true,
      quietMinutes: 15,
    });
  });

  test("merges patch into existing heartbeat block instead of overwriting", async () => {
    writeFileSync(
      configPath,
      JSON.stringify({ heartbeat: { quietMinutes: 30 } }, null, 2) + "\n",
    );

    const handler = findHandler("updateHeartbeatConfig");
    await handler({ body: { enabled: true } });

    const onDisk = readConfig();
    expect(onDisk).toEqual({
      heartbeat: { quietMinutes: 30, enabled: true },
    });
  });

  test.each([{ quietMinutes: 0 }, { quietMinutes: "15" }, { enabled: "yes" }])(
    "refuses %p without touching the file",
    async (body) => {
      writeFileSync(configPath, "{}\n");
      const handler = findHandler("updateHeartbeatConfig");
      await expect(handler({ body })).rejects.toThrow();
      expect(readConfig()).toEqual({});
    },
  );
});
