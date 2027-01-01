import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeIpcEndpointFile, resolveIpcEndpoint } from "./endpoint.js";
describe("resolveIpcEndpoint", () => {
  test("keeps long POSIX fallbacks deterministic and bounded", () => {
    const options = {
      workspaceDir: `/tmp/${"a".repeat(120)}`,
      platform: "darwin" as const,
    };
    const endpoint = resolveIpcEndpoint("assistant", options);
    expect(resolveIpcEndpoint("assistant", options)).toEqual(endpoint);
    expect(Buffer.byteLength(endpoint.path)).toBeLessThanOrEqual(103);
  });
  test("removes a stale socket file", () => {
    const dir = mkdtempSync(join(tmpdir(), "vellum-ipc-cleanup-"));
    const socketPath = join(dir, "assistant.sock");
    try {
      writeFileSync(socketPath, "stale");
      removeIpcEndpointFile(socketPath);
      expect(existsSync(socketPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
