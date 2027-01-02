import { mkdtempSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { AssistantIpcServer } from "../assistant-server.js";

const savedSocketDir = process.env.ASSISTANT_IPC_SOCKET_DIR;
let dir: string;
let server: AssistantIpcServer;

beforeEach(() => {
  // Short on purpose: macOS limits socket paths to 103 bytes.
  dir = mkdtempSync(join(tmpdir(), "priv-"));
  process.env.ASSISTANT_IPC_SOCKET_DIR = dir;
  server = new AssistantIpcServer({ watchdogIntervalMs: 0 });
});

afterEach(() => {
  server.stop();
  rmSync(dir, { recursive: true, force: true });
  if (savedSocketDir === undefined) {
    delete process.env.ASSISTANT_IPC_SOCKET_DIR;
  } else {
    process.env.ASSISTANT_IPC_SOCKET_DIR = savedSocketDir;
  }
});

test("only the owner can open assistant.sock, also after it's put back", async () => {
  const path = join(dir, "assistant.sock");
  await server.start();
  expect(statSync(path).mode & 0o777).toBe(0o600);

  unlinkSync(path);
  expect(await server.rebindIfMissing()).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});
