import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Lockfile isolation (mirrors teleport.test.ts)
// ---------------------------------------------------------------------------

const testDir = mkdtempSync(join(tmpdir(), "cli-backup-test-"));
process.env.VELLUM_LOCKFILE_DIR = testDir;

// ---------------------------------------------------------------------------
// Mocks set up before importing the module under test
// ---------------------------------------------------------------------------

import * as fs from "node:fs";

import * as backupsDir from "@vellumai/environments/backups-dir";

import * as assistantConfig from "../lib/assistant-config.js";
import * as guardianToken from "../lib/guardian-token.js";

const findAssistantByNameMock = spyOn(
  assistantConfig,
  "findAssistantByName",
).mockReturnValue(null);

// Restored in afterAll: a leaked loadGuardianToken spy would reach
// guardian-token.test.ts and setup.test.ts in the same `bun test` run.
const loadGuardianTokenSpy = spyOn(
  guardianToken,
  "loadGuardianToken",
).mockReturnValue({
  accessToken: "local-token",
  accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
} as unknown as ReturnType<typeof guardianToken.loadGuardianToken>);
const leaseGuardianTokenSpy = spyOn(
  guardianToken,
  "leaseGuardianToken",
).mockResolvedValue({
  accessToken: "leased-token",
  accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
} as unknown as Awaited<ReturnType<typeof guardianToken.leaseGuardianToken>>);

const getBackupsDirMock = spyOn(backupsDir, "getBackupsDir").mockReturnValue(
  "/tmp/backups-default",
);

const mkdirSyncMock = spyOn(fs, "mkdirSync").mockImplementation(
  (() => undefined) as never,
);
const writeFileSyncMock = spyOn(fs, "writeFileSync").mockImplementation(
  () => undefined,
);

let originalFetch: typeof globalThis.fetch;
let exitMock: ReturnType<typeof mock>;

function setArgv(...rest: string[]) {
  process.argv = ["bun", "vellum", "backup", ...rest];
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  exitMock = mock((code?: number) => {
    throw new Error(`process.exit:${code}`);
  });
  process.exit = exitMock as unknown as typeof process.exit;

  findAssistantByNameMock.mockReset();
  findAssistantByNameMock.mockReturnValue(null);
  getBackupsDirMock.mockReset();
  getBackupsDirMock.mockReturnValue("/tmp/backups-default");
  loadGuardianTokenSpy.mockReset();
  loadGuardianTokenSpy.mockReturnValue({
    accessToken: "local-token",
    accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  } as unknown as ReturnType<typeof guardianToken.loadGuardianToken>);
  leaseGuardianTokenSpy.mockReset();
  leaseGuardianTokenSpy.mockResolvedValue({
    accessToken: "leased-token",
    accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
  } as unknown as Awaited<ReturnType<typeof guardianToken.leaseGuardianToken>>);
  mkdirSyncMock.mockReset();
  mkdirSyncMock.mockImplementation((() => undefined) as never);
  writeFileSyncMock.mockReset();
  writeFileSyncMock.mockImplementation(() => undefined);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  // Restore module-level spies so they don't bleed into other test files
  // when bun test runs the whole suite.
  findAssistantByNameMock.mockRestore();
  getBackupsDirMock.mockRestore();
  mkdirSyncMock.mockRestore();
  writeFileSyncMock.mockRestore();
  loadGuardianTokenSpy.mockRestore();
  leaseGuardianTokenSpy.mockRestore();
  rmSync(testDir, { recursive: true, force: true });
});

import { backup } from "../commands/backup.js";

describe("vellum backup <local>: guardian bootstrap secret", () => {
  test("passes the lockfile bootstrap secret when leasing a fresh guardian token", async () => {
    const localEntry = {
      assistantId: "local-assistant",
      runtimeUrl: "http://127.0.0.1:7830",
      cloud: "local",
      guardianBootstrapSecret: "bootstrap-secret-value",
    } satisfies assistantConfig.AssistantEntry;
    findAssistantByNameMock.mockReturnValue(localEntry);
    loadGuardianTokenSpy.mockReturnValue(null);
    setArgv("my-local", "--output", "/tmp/local-backup.vbundle");

    globalThis.fetch = mock(async () => {
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
      });
    }) as unknown as typeof globalThis.fetch;

    await backup();

    expect(leaseGuardianTokenSpy).toHaveBeenCalledWith(
      "http://127.0.0.1:7830",
      "local-assistant",
      "bootstrap-secret-value",
    );
  });
});

describe("vellum backup: --export-timeout flag", () => {
  test("rejects a non-numeric value before any lookup", async () => {
    setArgv("my-local", "--export-timeout", "soon");

    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => undefined,
    );
    try {
      await expect(backup()).rejects.toThrow("process.exit:1");
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("--export-timeout must be a positive number"),
      );
      expect(findAssistantByNameMock).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  test("rejects a non-positive value", async () => {
    setArgv("my-local", "--export-timeout", "0");

    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => undefined,
    );
    try {
      await expect(backup()).rejects.toThrow("process.exit:1");
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining("--export-timeout must be a positive number"),
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  test("accepts a valid override and completes the local export", async () => {
    const localEntry = {
      assistantId: "local-assistant",
      runtimeUrl: "http://127.0.0.1:7830",
      cloud: "local",
      guardianBootstrapSecret: "bootstrap-secret-value",
    } satisfies assistantConfig.AssistantEntry;
    findAssistantByNameMock.mockReturnValue(localEntry);
    setArgv(
      "my-local",
      "--export-timeout",
      "600",
      "--output",
      "/tmp/local-backup.vbundle",
    );

    globalThis.fetch = mock(async () => {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    await backup();

    expect(writeFileSyncMock).toHaveBeenCalledTimes(1);
    expect(writeFileSyncMock.mock.calls[0]![0]).toBe(
      "/tmp/local-backup.vbundle",
    );
  });
});
